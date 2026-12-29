/** 多库调度只保留活跃授权的轻量索引，开库和出站回合均经过同一租约池。 */
import { createSessionState, syncPaths } from './session-data';
import { t } from '../../core/i18n';
import type { LibraryEntry, LibrarySyncRow, ShareRoute } from '../../core/model';
import type { SyncTarget } from '../auth-transport';
import { createLibraryListener } from './library-listener';
import { sharedPeers, validGrant } from './library-sharing';
import { backoffDelay, runSyncCycle, scheduleSync } from './round-scheduler';
import { serverOptions } from './server-discovery';
import type { BackgroundHost } from './share-book';
import type { RuntimeState, runtimeIdentity, SyncDependencies } from './state-store';
import { countConflicts, createWorkerPool, type Job, syncRow } from './worker-pool';

export type ManageCommand = { action: 'pause' | 'resume' | 'rescan'; libraryId?: string };

export function createBackgroundSync(
  deps: SyncDependencies,
  identity: ReturnType<typeof runtimeIdentity>,
  host: BackgroundHost,
) {
  const jobs = new Map<string, Job>();
  // 桌面端只记录本次已恢复的库，新登记的库也从暂停开始。其余调用者保留默认开启策略。
  const defaultPaused = !!deps.pauseOnOpen && !deps.globalPauseOnOpen;
  const overrides = new Set<string>();
  const individuallyPaused = (id: string) => defaultPaused !== overrides.has(id);
  const setPaused = (id: string, pause: boolean) => {
    if (pause === defaultPaused) overrides.delete(id);
    else overrides.add(id);
  };
  const reserved = new Set<string>();
  const switching = new Set<string>();
  const summaries = new Map<string, LibrarySyncRow>();
  const interval = host.intervalMs ?? 60_000;
  let entries: LibraryEntry[] = [];
  let foreground: RuntimeState | undefined;
  let globalPause = !!deps.globalPauseOnOpen;
  let connectionRevision = 0;
  let stopped = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let wakeAt = Infinity;
  const paused = (id: string) => globalPause || individuallyPaused(id);
  const live = (job: Job) => !stopped && jobs.get(job.entry.sharedId) === job;
  const pool = createWorkerPool(deps, identity, host, {
    live,
    connection: () => foreground,
    wake: () => wake(Date.now()),
    request: job => {
      job.due = Math.min(job.due, Date.now() + 1000);
      wake(job.due);
    },
  });
  const listener = createLibraryListener(deps, identity.verify, {
    port: () => {
      for (const job of jobs.values()) if (job.secret !== undefined) return job.port;
    },
    target,
  });
  const report = (error: unknown) => deps.writeLog('sync:background', error);

  function target(route: ShareRoute): SyncTarget | undefined {
    const job = jobs.get(route.sharedId);
    if (!job || job.secret === undefined || !validGrant(identity, job.entry.sharedId, route)) return;
    const secret = job.secret;
    return {
      secret,
      open: async () => {
        if (!live(job) || !validGrant(identity, job.entry.sharedId, route)) return;
        try {
          const lease = await pool.incoming(job);
          if (!lease) return;
          if (!live(job) || !lease.state.config.enabled || lease.state.passphrase !== secret) {
            lease.release();
            return;
          }
          return { deps: serverOptions(lease.state), release: lease.release };
        } catch (error) {
          failed(job, error);
          return;
        }
      },
    };
  }

  function wake(at: number) {
    if (stopped || at >= wakeAt) return;
    clearTimeout(timer);
    wakeAt = at;
    timer = setTimeout(pump, Math.max(0, at - Date.now())).unref();
  }

  function failed(job: Job, error: unknown) {
    if (!live(job)) return;
    job.last = {
      ...syncRow(job.entry),
      phase: 'failed',
      error: error instanceof Error ? error.message : String(error),
    };
    report(error);
  }

  function pump() {
    wakeAt = Infinity;
    if (stopped) return;
    const now = Date.now();
    let next = Infinity;
    for (const job of jobs.values()) {
      if (job.running) continue;
      if (job.due > now) {
        next = Math.min(next, job.due);
        continue;
      }
      let pending: ReturnType<typeof pool.borrow>;
      try {
        pending = pool.borrow(job);
      } catch (error) {
        failed(job, error);
        job.due = now + interval;
        next = Math.min(next, job.due);
        continue;
      }
      // 饱和时由租约释放唤醒，避免忙轮询。
      if (!pending) break;
      job.running = true;
      job.due = Infinity;
      void round(job, pending);
    }
    wake(next);
  }

  async function round(job: Job, pending: NonNullable<ReturnType<typeof pool.borrow>>) {
    let delay = interval;
    try {
      const { state, release } = await pending;
      try {
        if (!live(job)) return;
        if (!state.config.enabled) {
          delay = Infinity;
          job.last = syncRow(job.entry, state);
          return;
        }
        if (!foreground?.config?.enabled || !foreground?.deps?.isLibrarySyncEnabled?.()) await listener.refresh();
        if (!live(job)) return;
        state.config.port = listener.port() || state.config.port;
        await runSyncCycle(state);
        if (!live(job)) return;
        job.last = syncRow(job.entry, state);
        if (state.status.failedPeers) {
          job.failures = (job.failures ?? 0) + 1;
          delay = Math.max(interval, backoffDelay(job.failures));
        } else job.failures = 0;
      } finally {
        release();
      }
    } catch (error) {
      failed(job, error);
    } finally {
      job.running = false;
      if (live(job)) {
        job.due = Math.min(job.due, Date.now() + delay);
        wake(job.due);
      }
    }
  }

  function reconcile(listen = true) {
    if (stopped) return Promise.resolve();
    const registry = deps.sharing!.registry();
    entries = registry.libraries;
    const known = new Set(entries.map(entry => entry.sharedId));
    for (const key of summaries.keys()) if (!known.has(key)) summaries.delete(key);
    const next = new Set<string>();
    const devices = new Map(identity.devices.list().map(device => [device.deviceId, device]));
    const pending: Promise<void>[] = [];
    for (const entry of entries) {
      const { sharedId, id } = entry;
      if (
        entry.syncEnabled === false ||
        id === registry.activeId ||
        paused(id) ||
        reserved.has(id) ||
        switching.has(id)
      )
        continue;
      const grants = identity.shares.byLibrary(sharedId).flatMap(share => {
        const device = devices.get(share.deviceId);
        if (!device || device.paused || share.status !== 'accepted' || share.queued) return [];
        return [[share.inviteId, device.deviceId, device.name, device.addresses]];
      });
      if (!grants.length) continue;
      next.add(sharedId);
      const fingerprint = JSON.stringify([id, entry.path, entry.layout, grants, connectionRevision]);
      const prior = jobs.get(sharedId);
      if (prior?.fingerprint === fingerprint) continue;
      if (prior) pending.push(retire(prior));
      jobs.set(sharedId, { entry, fingerprint, due: Date.now() + 500 });
    }
    for (const job of jobs.values()) if (!next.has(job.entry.sharedId)) pending.push(retire(job));
    if (jobs.size) wake(Date.now() + 500);
    if (listen) pending.push(listener.refresh());
    return Promise.all(pending).then(() => {});
  }

  function retire(job: Job) {
    if (job.last) summaries.set(job.entry.sharedId, job.last);
    jobs.delete(job.entry.sharedId);
    job.secret = undefined;
    return pool.retire(job.entry.id);
  }

  function changed() {
    try {
      void reconcile().catch(report);
    } catch (error) {
      for (const job of jobs.values()) void retire(job).catch(report);
      report(error);
    }
  }

  function rows(): LibrarySyncRow[] {
    return entries.map(entry => {
      const state = entry.sharedId === foreground?.sharedId ? foreground : pool.state(entry.id);
      const job = jobs.get(entry.sharedId);
      const cached = job?.last ?? summaries.get(entry.sharedId);
      const row =
        state && (state.status.running || !cached || state === foreground || state.status.lastCheck)
          ? syncRow(entry, state)
          : { ...(cached ?? syncRow(entry)) };
      if (entry.syncEnabled === false) row.phase = 'disabled';
      else if (paused(entry.id)) row.phase = 'paused';
      else if (!state && (!job || !job.last)) {
        row.phase = 'pending';
        row.error = undefined;
      }
      if (job && job.entry.id === entry.id && row.libraryId === entry.id && row.sharedId === entry.sharedId) {
        const counts = state?.status ?? job.conflictCounts;
        if (counts) row.conflicts = countConflicts(counts);
        row.clearPending = job.clearCounts?.clearPending;
        row.clearDisputes = job.clearCounts?.clearDisputes;
        row.clearRatings = job.clearCounts?.clearRatings;
        row.clearCountsUnknown = row.clearPending === undefined;
      }
      row.paused = individuallyPaused(entry.id);
      row.canRescan =
        row.phase !== 'disabled' &&
        !paused(entry.id) &&
        (state === foreground && foreground ? foreground.config.enabled && sharedPeers(foreground).length > 0 : !!job);
      row.running = row.phase === 'syncing';
      return row;
    });
  }

  async function manage(command: ManageCommand) {
    const id = command?.libraryId;
    if (deps.pauseOnOpen && id && command.action === 'pause' && !entries.some(entry => entry.id === id)) {
      entries = deps.sharing!.registry().libraries;
    }
    if (id && !entries.some(entry => entry.id === id)) await reconcile(false);
    if (
      !command ||
      !['pause', 'resume', 'rescan'].includes(command.action) ||
      (id !== undefined && !entries.some(entry => entry.id === id))
    )
      throw Error(t('无效请求。'));
    const owner = foreground;
    const affectsFront = owner && (!id || id === owner.deps.libraryId?.());
    if (command.action === 'rescan') {
      for (const job of jobs.values())
        if (!id || job.entry.id === id) {
          job.due = Date.now();
          job.failures = 0;
          pool.state(job.entry.id)?.peerBackoff.clear();
        }
      wake(Date.now());
      if (affectsFront && owner.config.enabled && owner.deps.isLibrarySyncEnabled?.()) {
        owner.peerBackoff.clear();
        scheduleSync(owner);
      }
    } else {
      const pause = command.action === 'pause';
      if (id) setPaused(id, pause);
      else globalPause = pause;
      if (affectsFront && paused(owner.deps.libraryId?.() ?? 'default')) owner.cycleController?.abort();
      const affected = id ? entries.find(entry => entry.id === id) : undefined;
      await Promise.all([reconcile(), pause ? listener.drain(affected?.sharedId) : undefined]);
    }
  }

  async function exclusive<T>(id: string, run: () => Promise<T>) {
    if (reserved.has(id) || switching.has(id) || foreground?.deps.libraryId?.() === id)
      throw Error(t('资料库正在切换。'));
    reserved.add(id);
    try {
      await reconcile();
      await pool.retire(id);
      return await run();
    } finally {
      reserved.delete(id);
      changed();
    }
  }

  // 已在同步的库借用现有租约。其余库只按需打开本地冲突存储，不读取口令或启动网络。
  let local = Promise.resolve();
  async function withConflicts<T>(entry: LibraryEntry, work: (state: RuntimeState) => Promise<T>) {
    const job = jobs.get(entry.sharedId);
    if (job && job.entry.id === entry.id) {
      const lease = await pool.incoming(job);
      if (!lease) throw Error(t('资料库暂不可用。'));
      try {
        return await work(lease.state);
      } finally {
        lease.release();
      }
    }
    const run = local.then(() =>
      exclusive(entry.id, async () => {
        if (stopped || !foreground) throw Error(t('资料库正在切换。'));
        const client = host.open(entry, 'conflicts');
        try {
          await client.ready;
          const { state } = createSessionState(
            {
              ...deps,
              ...syncPaths(deps, entry.id, entry.layout === 'named' ? entry.path : undefined),
              libraryId: () => entry.id,
              isLibrarySyncEnabled: () => false,
              isDatabaseRunning: () => client.available,
              waitForDatabase: () => client.ready,
              call: (action, payload) => client.request(action, payload),
            },
            identity,
          );
          state.config.enabled = false;
          return await work(state);
        } finally {
          await client.close();
        }
      }),
    );
    local = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  async function suspend(nextId?: string) {
    if (deps.globalPauseOnOpen && !globalPause) await manage({ action: 'pause' });
    if (defaultPaused && nextId) setPaused(nextId, true);
    if (foreground) {
      const old = entries.find(entry => entry.sharedId === foreground?.sharedId);
      if (old) {
        summaries.set(old.sharedId, syncRow(old, foreground));
        switching.add(old.id);
      }
    }
    foreground = undefined;
    listener.detach();
    if (nextId) {
      switching.add(nextId);
      await reconcile(false);
      await pool.retire(nextId);
      return;
    }
    stopped = true;
    clearTimeout(timer);
    wakeAt = Infinity;
    jobs.clear();
    await Promise.all([pool.stop(), listener.stop(), local]);
  }

  return {
    changed,
    reconcile,
    rows,
    paused,
    manage,
    exclusive,
    suspend,
    withConflicts,
    globalPaused: () => globalPause,
    connectionChanged: () => {
      connectionRevision++;
      return reconcile();
    },
    async attach(state: RuntimeState) {
      if (stopped && defaultPaused) overrides.clear();
      stopped = false;
      switching.clear();
      foreground = state;
      listener.attach(state);
      await reconcile(false);
    },
  };
}
