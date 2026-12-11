/** 同步回合调度：唤醒与定时触发、多对端重试、指数退避和状态收尾。 */
import { t } from '../../core/i18n';
import type { SyncPeer } from '../auth-transport';
import { failureKind, firstReachable, LAN_ANNOUNCE_TTL_MS, syncErrorMessage, syncPeerPost } from '../auth-transport';
import { createChangePush, isLocalChangeAction, type ChangePush } from '../op-reducers';
import { type PeerSyncContext, runSyncWithPeer } from './peer-protocol';
import {
  librarySyncAllowed,
  pushSyncLog,
  recordFailure,
  refreshPendingCounts,
  type RuntimeState,
  type SyncPeerResult,
  writeLastOk,
} from './state-store';

export function backoffDelay(failures: number, jitter = Math.random()): number {
  const base = [0, 15_000, 60_000, 3 * 60_000, 10 * 60_000][Math.min(Math.max(0, failures), 4)];
  return base * Math.max(0, 1 + (jitter * 0.2 - 0.1));
}

function peerContext(state: RuntimeState): PeerSyncContext {
  return {
    contentSync: state.deps.contentSync,
    identity: {
      deviceId: state.deviceId,
      deviceName: state.deviceName,
      passphrase: state.passphrase,
      port: state.config.port,
      getVersion: state.deps.getVersion,
    },
    status: state.status,
    state: {
      call: state.deps.call,
      nudgeAddresses: state.nudgeAddresses,
      reportedPeerVersions: state.reportedPeerVersions,
      contentWaitByDevice: state.contentWaitByDevice,
    },
    log: {
      writeLog: state.deps.writeLog,
      pushSyncLog: entry => pushSyncLog(state, entry),
      getLastLogSignature: () => state.lastLogSignature,
      setLastLogSignature: signature => {
        state.lastLogSignature = signature;
      },
      recordFailure: (kind, peer, address, message) => recordFailure(state, kind, peer, address, message),
    },
    sync: {
      writeConflicts: (conflicts, peer) => state.conflicts!.writeConflicts(conflicts, peer),
      promoteLegacyDecisions: () => state.conflicts!.promoteLegacyDecisions(),
      saveLastOk: at => writeLastOk(state.deps.stateDir, at, state.deps.writeLog),
      refreshPendingCounts: () => refreshPendingCounts(state),
    },
  };
}

async function syncWithPeer(
  state: RuntimeState,
  base: string,
  signal: AbortSignal,
  onConnect: () => void,
): Promise<{ deviceId: string }> {
  return runSyncWithPeer(peerContext(state), base, signal, onConnect);
}

const transient = (error: unknown) => {
  const item = error as Error & { cause?: { code?: string }; name?: string };
  if (item?.name === 'TimeoutError') return true;
  const code = item?.cause?.code || '';
  if (code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EPIPE' || code === 'UND_ERR_SOCKET') return true;
  return /fetch failed/i.test(String(item?.message || ''));
};

async function syncPeerWithRetry(
  state: RuntimeState,
  address: string,
  signal: AbortSignal,
  onConnect: () => void,
): Promise<{ deviceId: string }> {
  try {
    return await syncWithPeer(state, address, signal, onConnect);
  } catch (error) {
    if (signal.aborted || !transient(error)) throw error;
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (signal.aborted) throw error;
    return await syncWithPeer(state, address, signal, onConnect);
  }
}

export function scheduleAutomaticSync(state: RuntimeState): void {
  if (state.automaticSync) clearTimeout(state.automaticSync);
  state.automaticSync = setTimeout(
    () => {
      backgroundSync(state);
      scheduleAutomaticSync(state);
    },
    45_000 + Math.floor(Math.random() * 30_000),
  );
  state.automaticSync.unref?.();
}

function backgroundSync(state: RuntimeState): void {
  if (!state.deps.isDatabaseRunning() || !state.passphrase) return;
  void runSyncCycle(state)
    .then(async () => {
      if (!state.pendingNudge) return;
      state.pendingNudge = false;
      await nudgePeersToPull(state);
    })
    .catch(error => state.deps.writeLog(t('同步'), error));
}

export function scheduleSync(state: RuntimeState, nudgeAfter = false): void {
  if (nudgeAfter) state.pendingNudge = true;
  clearTimeout(state.nextSync);
  state.nextSync = setTimeout(() => backgroundSync(state), 1000).unref();
}

export async function nudgePeersToPull(state: RuntimeState): Promise<void> {
  const addresses = [...new Set(state.lastOkAddresses.filter(address => state.nudgeAddresses.has(address)))];
  for (const address of addresses) {
    try {
      await syncPeerPost(address, state.passphrase)(
        '/sync/notify',
        { deviceId: state.deviceId, name: state.deviceName, port: state.config.port },
        AbortSignal.timeout(5000),
      );
    } catch {
      // 唤醒通知为尽力而为，对端不可达时由定时同步兜底
    }
  }
}

export function createRuntimeChangePush(state: RuntimeState): ChangePush {
  return createChangePush({
    push: async () => {
      if (!state.deps.isDatabaseRunning() || !state.passphrase) return;
      await runSyncCycle(state);

      scheduleAutomaticSync(state);
      await nudgePeersToPull(state);
    },
    onError: error => state.deps.writeLog(t('同步'), error),
  });
}

export function notifyLocalChange(state: RuntimeState, action?: string): void {
  if (!state.config.enabled || !librarySyncAllowed(state) || !state.config.peers.length || !state.passphrase) return;
  if (action && !isLocalChangeAction(action)) return;
  state.changePush!.notify();
}

export function runSyncCycle(state: RuntimeState): Promise<void> {
  if (state.activeSyncCycle) return state.activeSyncCycle;
  if (!state.config.enabled || !librarySyncAllowed(state) || !state.config.peers.length) return Promise.resolve();
  state.cycleController = new AbortController();
  state.activeSyncCycle = performSyncCycle(state, [...state.config.peers], state.cycleController.signal).finally(() => {
    state.activeSyncCycle = undefined;
    state.cycleController = undefined;
  });
  return state.activeSyncCycle;
}

async function performSyncCycle(state: RuntimeState, peers: SyncPeer[], signal: AbortSignal): Promise<void> {
  let connected = false,
    succeeded = 0;
  const started = Date.now(),
    beforePull = state.status.pulled,
    beforePush = state.status.pushed;
  const failures: string[] = [];
  const okAddresses: string[] = [];

  const peerResults: SyncPeerResult[] = [...(state.status.peers || [])];
  state.status.running = true;
  state.status.lastCheck = started;

  const devices = new Map<string, SyncPeer[]>();
  for (const peer of peers) {
    const list = devices.get(peer.name) || [];
    list.push(peer);
    devices.set(peer.name, list);
  }
  const record = (address: string, name: string, ok: boolean, message: string) => {
    const hit = peerResults.find(item => item.address === address);
    const result = { name, address, ok, at: Date.now(), message };
    if (hit) Object.assign(hit, result);
    else peerResults.push(result);
  };
  try {
    for (const [name, addresses] of devices) {
      if (signal.aborted) break;

      const learned = state.deviceIdByName.get(name);
      const discovered = learned ? (state.discovery?.addressesFor(learned) ?? []) : [];
      const fresh = learned ? Date.now() - (state.discovery?.lastSeenAt(learned) ?? 0) <= LAN_ANNOUNCE_TTL_MS : false;
      const extra = discovered
        .filter(address => !addresses.some(peer => peer.address === address))
        .map(address => ({ name, address }));
      const candidates = fresh ? [...extra, ...addresses] : [...addresses, ...extra];

      const backedOff = (peer: { address: string }) => {
        const backoff = state.peerBackoff.get(peer.address);
        return Boolean(backoff && backoff.until > Date.now() && candidates.length > 1);
      };
      const activeCandidates = candidates.filter(peer => !backedOff(peer));
      const probeErrors = new Map<string, unknown>();
      const winner = await firstReachable(
        (address, probeSignal) => syncPeerPost(address, state.passphrase)('/sync/health', {}, probeSignal),
        activeCandidates.map(peer => peer.address),
        {
          signal,
          onFailure: (address, error) => {
            probeErrors.set(address, error);
          },
        },
      );
      const ordered = winner
        ? [...candidates.filter(peer => peer.address === winner), ...candidates.filter(peer => peer.address !== winner)]
        : candidates;
      let deviceOk = false,
        lastError: unknown = undefined,
        skipped = 0,
        attempted = 0;
      const recordPeerError = (peer: { address: string }, error: unknown, startedAt: number) => {
        lastError = error;
        const count = (state.peerBackoff.get(peer.address)?.failures ?? 0) + 1;
        state.peerBackoff.set(peer.address, { failures: count, until: Date.now() + backoffDelay(count) });
        const message = syncErrorMessage(error);
        const kind = failureKind(error);
        recordFailure(state, kind, name, peer.address, message);
        record(peer.address, name, false, message);
        const signature = 'error:' + name + '@' + peer.address + ':' + message;
        if (signature !== state.lastLogSignature) {
          state.lastLogSignature = signature;
          pushSyncLog(state, {
            at: Date.now(),
            peer: name,
            ok: false,
            pulled: 0,
            pushed: 0,
            ms: Date.now() - startedAt,
            message,
            kind,
          });
        }
      };
      if (!winner && activeCandidates.length >= 2 && probeErrors.size === activeCandidates.length && !signal.aborted) {
        for (const peer of activeCandidates) {
          attempted++;
          recordPeerError(peer, probeErrors.get(peer.address), started);
        }
      } else
        for (const peer of ordered) {
          if (signal.aborted) break;
          const backoff = state.peerBackoff.get(peer.address);

          if (backoff && backoff.until > Date.now() && candidates.length > 1) {
            skipped++;
            continue;
          }
          attempted++;
          const startedAt = Date.now();
          state.status.activePeer = peer.address;
          try {
            const reachable = await syncPeerWithRetry(state, peer.address, signal, () => {
              connected = true;
              state.status.connected = true;
            });
            if (reachable?.deviceId) state.deviceIdByName.set(name, reachable.deviceId);
            state.peerBackoff.delete(peer.address);
            succeeded += 1;
            deviceOk = true;
            okAddresses.push(peer.address);
            record(peer.address, name, true, '');
            break;
          } catch (error) {
            if (signal.aborted) break;
            recordPeerError(peer, error, startedAt);
          }
        }

      if (deviceOk) state.deviceFailures.delete(name);
      else {
        const message = lastError
          ? syncErrorMessage(lastError)
          : attempted
            ? t('连接超时（5 秒）。')
            : state.deviceFailures.get(name) || t('对端暂时不可达，正在退避重试。');
        state.deviceFailures.set(name, message);
        failures.push(name + '（' + candidates.map(peer => peer.address).join(' / ') + '）：' + message);
      }
    }
  } finally {
    state.lastOkAddresses = okAddresses;
    state.status.connected = connected && !signal.aborted;
    state.status.okPeers = succeeded;
    state.status.failedPeers = failures.length;
    state.status.peers = peerResults;
    state.status.activePeer = '';
    state.status.error = failures.join('；');
    if (failures.length) {
      const signature = 'fail:' + failures.join('|');
      if (signature !== state.lastFailureSignature) {
        state.lastFailureSignature = signature;
        state.deps.writeLog(t('同步失败'), failures.join('；'));
      }
    } else state.lastFailureSignature = '';
    const day = new Date().toISOString().slice(0, 10);

    if (!failures.length && succeeded > 0 && day !== state.lastHeartbeatDay) {
      state.lastHeartbeatDay = day;
      state.deps.writeLog(
        t('同步心跳'),
        JSON.stringify({
          ok: true,
          peers: peers.length,
          devices: devices.size,
          lastOk: state.status.lastOk,
          at: started,
          version: state.deps.getVersion(),
        }),
      );
    }
    state.status.lastCycle = {
      pulled: state.status.pulled - beforePull,
      pushed: state.status.pushed - beforePush,
      ms: Date.now() - started,
      failed: failures.length,
    };
    state.status.running = false;
  }
}
