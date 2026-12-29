/** 同步回合调度：唤醒与定时触发、多对端重试、指数退避和状态收尾。 */
import { t } from '../../core/i18n';
import type { SyncPeer } from '../auth-transport';
import { recordRestoreCheck } from './restore-checks';
import {
  pullRestore,
  RESTORE_BLOCKED,
  failureKind,
  firstReachable,
  LAN_ANNOUNCE_TTL_MS,
  syncErrorMessage,
  syncPeerPost,
} from '../auth-transport';
import { type ChangePush, createChangePush, isLocalChangeAction } from '../op-reducers';
import { sharedPeers, shareRoute, validGrant } from './library-sharing';
import { type PeerSyncContext, runSyncWithPeer } from './peer-protocol';

import {
  librarySyncAllowed,
  pushSyncLog,
  type RuntimeState,
  recordFailure,
  refreshPendingCounts,
  type SyncPeerResult,
  writeLastOk,
} from './state-store';

export function backoffDelay(failures: number, jitter = Math.random()): number {
  const base = [0, 15_000, 60_000, 3 * 60_000, 10 * 60_000][Math.min(Math.max(0, failures), 4)];
  return base * Math.max(0, 1 + (jitter * 0.2 - 0.1));
}

function peerContext(state: RuntimeState, name: string): PeerSyncContext {
  return {
    contentSync: state.deps.contentSync,
    identity: {
      requirePriorityScale: state.deps.requirePriorityScale,
      deviceId: state.deviceId,
      deviceName: state.deviceName,
      passphrase: state.passphrase,
      port: state.config.port,
      getVersion: state.deps.getVersion,
    },
    status: state.status,
    state: {
      call: state.deps.call,
      sharedId: state.sharedId,
      gapStore: state.gapStore,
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
      writeConflicts: (conflicts, peer, deviceId) => state.conflicts!.writeConflicts(conflicts, peer, deviceId),
      promoteLegacyDecisions: () => state.conflicts!.promoteLegacyDecisions(),
      saveLastOk: at => {
        state.status.lastOkPeer = name;
        writeLastOk(state.deps.stateDir, at, state.deps.writeLog, name);
      },
      refreshPendingCounts: () => refreshPendingCounts(state),
    },
  };
}

class RestoreQueued extends Error {}

async function syncWithPeer(
  state: RuntimeState,
  base: string,
  signal: AbortSignal,
  onConnect: () => void,
  expectedId?: string,
  delivery?: PeerSyncContext['sync']['delivery'],
): Promise<{ deviceId: string }> {
  const route = shareRoute(state, expectedId);
  try {
    const name =
      state.devices.list().find(d => d.deviceId === expectedId)?.name ??
      state.config.peers.find(p => p.address === base)?.name ??
      base;
    const context = peerContext(state, name);
    context.sync.delivery = delivery;
    const result = await runSyncWithPeer(context, base, signal, onConnect, expectedId, route);
    if (route && !signal.aborted && result.deviceId === route.targetId)
      recordRestoreCheck(state, route.targetId, route.inviteId, true);
    return result;
  } catch (error) {
    if (route && !signal.aborted && (error as { status?: number; path?: string })?.status === RESTORE_BLOCKED) {
      recordRestoreCheck(state, route.targetId, route.inviteId, false);
      const { restore, getVersion, call } = state.deps;
      if (restore && (error as { path?: string }).path === '/sync/ping') {
        const secret = state.passphrase;
        const peerDevice = state.devices.list().find(d => d.deviceId === route.targetId);
        const queued = await pullRestore(
          restore.receive,
          route,
          base,
          secret,
          getVersion(),
          call,
          signal,
          commit => {
            // 关库期间原会话自身已停用，提交前仍需复核配对关系和原邀请。
            if (commit) {
              if (!validGrant(state, state.sharedId, { ...route, deviceId: route.targetId, targetId: route.deviceId }))
                throw Error(t('共享状态已改变，请刷新。'));
              return;
            }
            signal.throwIfAborted();
            const grant = shareRoute(state, expectedId);
            if (!grant || grant.inviteId !== route.inviteId || secret !== state.passphrase)
              throw Error(t('共享状态已改变，请刷新。'));
          },
          { peerDeviceId: route.targetId, peerName: peerDevice?.name, localName: state.deviceName },
        );
        if (queued) throw new RestoreQueued();
      }
    }
    throw error;
  } finally {
    state.status.syncStep = undefined;
    state.status.running = false;
    state.status.activePeer = '';
  }
}

const transient = (error: unknown) => {
  const item = error as Error & { cause?: { code?: string }; name?: string; status?: number };
  if (item?.status === 503) return true;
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
  expectedId?: string,
  delivery?: PeerSyncContext['sync']['delivery'],
): Promise<{ deviceId: string }> {
  try {
    return await syncWithPeer(state, address, signal, onConnect, expectedId, delivery);
  } catch (error) {
    if (signal.aborted || (error as { path?: string })?.path === '/sync/health' || !transient(error)) throw error;
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (signal.aborted) throw error;
    return await syncWithPeer(state, address, signal, onConnect, expectedId, delivery);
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
  if (!state.deps.isDatabaseRunning()) return;
  void runSyncCycle(state)
    .then(async () => {
      if (!state.pendingNudge) return;
      state.pendingNudge = false;
      await nudgePeersToPull(state);
    })
    .catch(error => state.deps.writeLog(t('同步'), error));
}

export function scheduleSync(state: RuntimeState, nudgeAfter = false): void {
  if (state.requestRound) return state.requestRound();
  if (nudgeAfter) state.pendingNudge = true;
  clearTimeout(state.nextSync);
  state.nextSync = setTimeout(() => backgroundSync(state), 1000).unref();
}

export async function nudgePeersToPull(state: RuntimeState): Promise<void> {
  const addresses = [...new Set(state.lastOkAddresses.filter(address => state.nudgeAddresses.has(address)))];
  for (const address of addresses) {
    try {
      const share = shareRoute(state, state.devices.pinnedId(address));
      const data = { deviceId: state.deviceId, name: state.deviceName, port: state.config.port };
      await syncPeerPost(address, state.passphrase)(
        '/sync/notify',
        share ? { share, data } : data,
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
      if (!state.deps.isDatabaseRunning()) return;
      await runSyncCycle(state);
      if (!state.config.enabled || !librarySyncAllowed(state)) return;
      scheduleAutomaticSync(state);
      await nudgePeersToPull(state);
    },
    onError: error => state.deps.writeLog(t('同步'), error),
  });
}

export function notifyLocalChange(state: RuntimeState, action?: string): void {
  if (!state.config.enabled || !librarySyncAllowed(state) || !sharedPeers(state).length) return;
  if (action && !isLocalChangeAction(action)) return;
  if (action === 'deckConfigSave') {
    if (!state.deps.requirePriorityScale || !state.deps.isDatabaseRunning()) return;
    void state.deps
      .call('syncPriorityScale')
      .then(scale => {
        if (scale === 'ascending-v1' && state.config.enabled && librarySyncAllowed(state)) state.changePush?.notify();
      })
      .catch(error => state.deps.writeLog(t('设置同步失败 {0}', state.deviceName), error));
    return;
  }
  state.changePush!.notify();
}

export function runSyncCycle(state: RuntimeState): Promise<void> {
  if (state.activeSyncCycle) return state.activeSyncCycle;
  const peers = sharedPeers(state).filter(peer => !peer.paused || state.devices.pinnedId(peer.address));
  if (!state.config.enabled || !librarySyncAllowed(state) || !peers.length) return Promise.resolve();
  state.cycleController = new AbortController();
  state.activeSyncCycle = performSyncCycle(state, [...peers], state.cycleController.signal).finally(() => {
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
  // 探测不可达只更新连接诊断；握手后的错误保留同步失败记录。
  let offlineOnly = true;
  state.status.lastCheck = started;

  // A legacy peer can have several addresses. Once any address is paired,
  // do not silently use its other addresses without the confirmed identity.
  const pairedNames = new Set(peers.filter(peer => state.devices.pinnedId(peer.address)).map(peer => peer.name));
  const devices = new Map<string, SyncPeer[]>();
  for (const peer of peers) {
    const pinned = state.devices.pinnedId(peer.address);
    if (!pinned && pairedNames.has(peer.name)) continue;
    const key = pinned ? 'id:' + pinned : 'legacy:' + peer.name;
    const list = devices.get(key) || [];
    list.push(peer);
    devices.set(key, list);
  }
  let delivery: NonNullable<PeerSyncContext['sync']['delivery']> = {};
  let initialPull = state.status.pulled;
  const record = (address: string, name: string, ok: boolean, message: string) => {
    const hit = peerResults.find(item => item.address === address);
    const result = {
      name,
      address,
      ok,
      at: Date.now(),
      message,
      received: delivery.received,
      awaiting: delivery.awaiting,
      pulled: state.status.pulled - initialPull,
    };
    if (hit) Object.assign(hit, result);
    else peerResults.push(result);
  };
  try {
    for (const configured of devices.values()) {
      if (signal.aborted) break;
      delivery = {};
      initialPull = state.status.pulled;
      const pinned = state.devices.pinnedId(configured[0].address);
      const bound = pinned ? state.devices.list().find(device => device.deviceId === pinned) : undefined;
      if (pinned && !bound) {
        offlineOnly = false;
        failures.push(t('设备标识与对端不匹配，已拒绝连接。'));
        continue;
      }
      if (bound?.paused) continue;
      const name = configured[0].name;
      const addresses = bound ? bound.addresses.map(address => ({ name, address })) : configured;
      const learned = bound?.deviceId ?? state.deviceIdByName.get(name);
      const discovered = learned && !bound ? (state.discovery?.addressesFor(learned) ?? []) : [];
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
      const route = shareRoute(state, pinned);
      const winner = await firstReachable(
        (address, probeSignal) =>
          syncPeerPost(address, state.passphrase)('/sync/health', route ? { share: route, data: {} } : {}, probeSignal),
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
        lastError: unknown;
      const recordPeerError = (peer: { address: string }, error: unknown, startedAt: number) => {
        lastError = error;
        const count = (state.peerBackoff.get(peer.address)?.failures ?? 0) + 1;
        state.peerBackoff.set(peer.address, { failures: count, until: Date.now() + backoffDelay(count) });
        const message = syncErrorMessage(error, delivery.awaiting);
        const kind = failureKind(error);
        recordFailure(state, kind, name, peer.address, message);
        record(peer.address, name, false, message);
        if (
          (error as { path?: string })?.path === '/sync/health' &&
          ['refused', 'reset', 'unreachable', 'dns', 'timeout'].includes(kind)
        )
          return;
        offlineOnly = false;
        const signature = 'error:' + name + '@' + peer.address + ':' + message;
        if (signature !== state.lastLogSignature) {
          state.lastLogSignature = signature;
          pushSyncLog(state, {
            at: Date.now(),
            peer: name,
            ok: false,
            pulled: state.status.pulled - initialPull,
            pushed: delivery.received ?? 0,
            ms: Date.now() - startedAt,
            message,
            kind,
          });
        }
      };
      if (!winner && activeCandidates.length >= 2 && probeErrors.size === activeCandidates.length && !signal.aborted) {
        for (const peer of activeCandidates) {
          recordPeerError(peer, probeErrors.get(peer.address), started);
        }
      } else
        for (const peer of ordered) {
          if (signal.aborted) break;
          if (backedOff(peer)) continue;
          const startedAt = Date.now();
          delivery = {};
          initialPull = state.status.pulled;
          try {
            const reachable = await syncPeerWithRetry(
              state,
              peer.address,
              signal,
              () => {
                state.status.running = true;
                state.status.activePeer = peer.address;
                connected = true;
                state.status.connected = true;
              },
              bound?.deviceId,
              delivery,
            );
            if (reachable?.deviceId) state.deviceIdByName.set(name, reachable.deviceId);
            state.peerBackoff.delete(peer.address);
            succeeded += 1;
            deviceOk = true;
            okAddresses.push(peer.address);
            record(peer.address, name, true, '');
            break;
          } catch (error) {
            if (error instanceof RestoreQueued) return;
            if (signal.aborted) break;
            recordPeerError(peer, error, startedAt);
          }
        }

      if (deviceOk) state.deviceFailures.delete(name);
      else {
        if (!lastError) offlineOnly = false;
        const message = lastError
          ? syncErrorMessage(lastError, delivery.awaiting)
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
    const offline = failures.length > 0 && offlineOnly && !connected && !signal.aborted;
    state.status.error = offline ? t('离线') : failures.join('；');
    if (failures.length && !offline) {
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
  }
}
