/** 后台租约按库独占，正在启动、工作和回收的数据库都占用名额。 */
import { t } from '../../core/i18n';
import type { LibraryEntry, LibrarySyncRow } from '../../core/model';
import { countConflictObjects, structureConflictCount } from '../../core/sync-conflict-counts';
import { createSessionState, readSyncSettings, syncPaths } from './session-data';
import type { BackgroundClient, BackgroundHost } from './share-book';
import {
  refreshSettingsConflicts,
  type RuntimeState,
  type runtimeIdentity,
  type SyncDependencies,
} from './state-store';

export type Job = {
  entry: LibraryEntry;
  fingerprint: string;
  due: number;
  secret?: string;
  port?: number;
  last?: LibrarySyncRow;
  conflictCounts?: Pick<
    RuntimeState['status'],
    'conflicts' | 'contentConflicts' | 'settingsConflicts' | 'structureConflicts'
  >;
  clearCounts?: Pick<LibrarySyncRow, 'clearPending' | 'clearDisputes' | 'clearRatings'>;
  running?: boolean;
  failures?: number;
};

type Counts = NonNullable<Job['conflictCounts']> & Partial<Pick<RuntimeState['status'], 'pendingItems'>>;

// status.structureConflicts 在同步入站时已折算为分区数；仅缺该值时按等待项推断待办分区。
function structureCount(status: Counts) {
  return status.structureConflicts ?? structureConflictCount(undefined, status.pendingItems);
}

export function countConflicts(status: Counts) {
  return countConflictObjects({
    schedule: status.conflicts,
    content: status.contentConflicts,
    structure: structureCount(status),
    settings: status.settingsConflicts,
  });
}

export function syncRow(entry: LibraryEntry, state?: RuntimeState): LibrarySyncRow {
  const status = state?.status;
  const kind = state?.failureEvents[0]?.kind;
  const offline = !!kind && ['refused', 'reset', 'unreachable', 'dns', 'timeout'].includes(kind);
  const phase =
    entry.syncEnabled === false || (state && !state.config.enabled)
      ? 'disabled'
      : status?.running
        ? 'syncing'
        : status?.error
          ? offline
            ? 'offline'
            : 'failed'
          : status?.okPeers
            ? 'complete'
            : 'pending';
  return {
    libraryId: entry.id,
    sharedId: entry.sharedId,
    phase,
    lastOk: status?.lastOk,
    lastOkPeer: status?.lastOkPeer,
    syncStep: status?.syncStep,
    transfers: status?.transfers,
    incomingChecks: status?.incomingChecks,
    pendingCount: status?.pendingCountsKnown ? status.pendingCount : undefined,
    pendingBytes: status?.pendingCountsKnown ? status.pendingBytes : undefined,
    error: status?.error || undefined,
    running: !!status?.running,
    clearPending: status?.clearPending,
    clearDisputes: status?.clearDisputes,
    clearRatings: status?.clearRatings,
    conflicts: status ? countConflicts(status) : undefined,
  };
}

type Slot = {
  job: Job;
  client: BackgroundClient;
  state?: RuntimeState;
  ready: Promise<RuntimeState>;
  users: number;
  idle?: ReturnType<typeof setTimeout>;
  released: number;
  closing?: Promise<void>;
};

export function createWorkerPool(
  deps: SyncDependencies,
  identity: ReturnType<typeof runtimeIdentity>,
  host: BackgroundHost,
  callbacks: {
    connection?: () => RuntimeState | undefined;
    wake: () => void;
    request: (job: Job) => void;
    live: (job: Job) => boolean;
  },
) {
  const slots = new Map<string, Slot>();
  const idleMs = host.idleMs ?? 15_000;
  const limit = 2;
  let waiting = 0;

  function retire(id: string): Promise<void> {
    const slot = slots.get(id);
    if (!slot) return Promise.resolve();
    if (slot.closing) return slot.closing;
    clearTimeout(slot.idle);
    if (slot.state) {
      // 入站不一定伴随出站回合。回收时只复制计数，旧连接的迟到回复不能改写快照。
      if (slot.state.status && callbacks.live(slot.job)) {
        const { conflicts, contentConflicts, settingsConflicts } = slot.state.status;
        slot.job.conflictCounts = {
          conflicts,
          contentConflicts,
          settingsConflicts,
          structureConflicts: structureCount(slot.state.status),
        };
      }
      slot.state.cycleController?.abort();
      slot.state.config.enabled = false;
      slot.state.passphrase = '';
    }
    slot.closing = Promise.resolve().then(async () => {
      try {
        await slot.state?.activeSyncCycle?.catch(error => deps.writeLog('sync:background-stop', error));
        await slot.client.close();
      } finally {
        slots.delete(id);
        callbacks.wake();
      }
    });
    return slot.closing;
  }

  function release(slot: Slot) {
    if (--slot.users || slot.closing) return;
    slot.released = Date.now();
    slot.idle = setTimeout(() => {
      void retire(slot.job.entry.id).catch(error => deps.writeLog('sync:background-idle', error));
    }, idleMs).unref();
    callbacks.wake();
  }

  async function initialize(owner: Slot) {
    const { job, client } = owner;
    const { entry } = job;
    const active = () => client.available && slots.get(entry.id) === owner && !owner.closing && callbacks.live(job);
    const check = () => {
      if (!active()) throw Error(t('共享状态已改变，请刷新。'));
    };
    await client.ready;
    check();
    const { state, conflicts } = createSessionState(
      {
        ...deps,
        ...syncPaths(deps, entry.id, entry.layout === 'named' ? entry.path : undefined),
        libraryId: () => entry.id,
        libraryRoot: () => entry.path,
        isLibrarySyncEnabled: active,
        isDatabaseRunning: active,
        waitForDatabase: async () => check(),
        call: async <T = unknown>(action: string, payload?: unknown) => {
          check();
          // 仅在本次后台读取仍最新且租约有效时发布全套计数。失败和残缺回复保留未知状态。
          const token = action === 'syncPendingCounts' ? (job.clearCounts = {}) : undefined;
          const result = await client.request<T>(action, payload);
          if (token && token === job.clearCounts && active()) {
            const { clearPending, clearDisputes, clearRatings } = (result ?? {}) as LibrarySyncRow;
            if (
              [clearPending, clearDisputes, clearRatings].every(
                n => n !== undefined && Number.isSafeInteger(n) && n >= 0,
              )
            )
              job.clearCounts = { clearPending, clearDisputes, clearRatings };
          }
          check();
          return result;
        },
      },
      identity,
    );
    if (job.conflictCounts) Object.assign(state.status, job.conflictCounts);
    state.requestRound = () => {
      if (active()) callbacks.request(job);
    };
    await readSyncSettings(state);
    check();
    // 只给已获双端授权、未存独立口令的库借用本机连接，不向库中拷贝口令或旧地址。
    const connection = callbacks.connection?.();
    if (!state.passphrase && connection?.config.enabled && connection.passphrase) {
      state.passphrase = connection.passphrase;
      state.config.enabled = true;
      state.config.port = connection.config.port;
    }
    if (state.config.enabled) {
      await Promise.all([conflicts.listScheduleConflicts(), refreshSettingsConflicts(state)]);
      check();
    }
    job.secret = state.config.enabled ? state.passphrase : undefined;
    job.port = job.secret !== undefined ? state.config.port : undefined;
    return state;
  }

  function borrow(job: Job) {
    const { id } = job.entry;
    let slot = slots.get(id);
    if (slot?.closing || (slot && (slot.job !== job || slot.users >= 8)) || !callbacks.live(job)) return;
    if (!slot) {
      if (slots.size >= limit) {
        const idle = [...slots.values()].filter(s => !s.users && !s.closing).sort((a, b) => a.released - b.released)[0];
        if (idle) void retire(idle.job.entry.id).catch(error => deps.writeLog('sync:background-evict', error));
        return;
      }
      const client = host.open(job.entry);
      // 先登记槽位再启动异步初始化，旧租约迟到时不能借用同库的新连接。
      const created: Slot = {
        job,
        client,
        ready: Promise.resolve().then(() => initialize(created)),
        users: 0,
        released: 0,
      };
      slot = created;
      slots.set(id, slot);
    }
    const owner = slot;
    clearTimeout(owner.idle);
    owner.users++;
    return owner.ready
      .then(state => {
        if (owner.closing || !owner.client.available || !callbacks.live(job))
          throw Error(t('共享状态已改变，请刷新。'));
        owner.state = state;
        return { state, release: () => release(owner) };
      })
      .catch(error => {
        if (slots.get(id) === owner) void retire(id).catch(reason => deps.writeLog('sync:background-failed', reason));
        throw error;
      });
  }

  // 空闲回收可能恰逢新请求：等待旧句柄真正归还后重取，不能并开同库。
  // 不排队等待在途回合，以免两端在不同库上互等。
  async function incoming(job: Job) {
    const direct = borrow(job);
    if (direct) return direct;
    if (!callbacks.live(job) || waiting >= 8) return;
    const closing = slots.get(job.entry.id)?.closing ?? [...slots.values()].find(slot => slot.closing)?.closing;
    if (!closing) return;
    waiting++;
    try {
      await closing;
      return await borrow(job);
    } finally {
      waiting--;
    }
  }

  return {
    borrow,
    incoming,
    retire,
    state: (id: string) => {
      const slot = slots.get(id);
      return slot?.closing ? undefined : slot?.state;
    },
    stop: async () => {
      await Promise.all(
        [...slots.keys()].map(id => retire(id).catch(error => deps.writeLog('sync:background-stop', error))),
      );
    },
  };
}
