/** 单库同步会话：管理单库设置加载、垃圾回收定时器、IPC 绑定与挂起清理。 */
import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import type { createConflictFiles } from '../conflicts';
import { registerDeviceIpc } from './device-pairing';
import { type ContentHistoryEntry, registerSyncIpc, type SyncIpcContext } from './ipc-bridge';
import { registerShareIpc, sharedPeers } from './library-sharing';
import {
  createRuntimeChangePush,
  notifyLocalChange,
  nudgePeersToPull,
  runSyncCycle,
  scheduleAutomaticSync,
  scheduleSync,
} from './round-scheduler';
import { startSyncServer, syncDiscoveryLifecycle } from './server-discovery';
import { createSessionState, readSyncSettings } from './session-data';
import {
  failureState,
  librarySyncAllowed,
  type RuntimeState,
  refreshPendingCounts,
  refreshSettingsConflicts,
  type runtimeIdentity,
  type SyncDependencies,
} from './state-store';

export function toIpcContext(state: RuntimeState, conflicts: ReturnType<typeof createConflictFiles>): SyncIpcContext {
  const deps = state.deps;
  return {
    contentSync: deps.contentSync,
    config: {
      getConfig: () => state.config,
      effectivePeers: () => sharedPeers(state),
      pairedId: address => state.devices.list().find(device => device.addresses.includes(address))?.deviceId,
      setConfig: next => {
        state.config = next;
      },
      getPassphrase: () => state.passphrase,
      setPassphrase: next => {
        state.passphrase = next;
      },
      getDeviceName: () => state.deviceName,
      setDeviceName: next => {
        state.deviceName = next;
      },
      isServerListening: () => Boolean(state.server?.listening),
      listeningAddress: () => {
        const socket = state.server?.address();
        return socket && typeof socket === 'object'
          ? { port: socket.port, local: socket.address === '127.0.0.1' || socket.address === '::1' }
          : undefined;
      },
    },
    database: {
      deviceProfile: deps.deviceProfile,
      call: deps.call,
      waitForDatabase: deps.waitForDatabase,
      isDatabaseRunning: deps.isDatabaseRunning,
      isLibrarySyncEnabled: deps.isLibrarySyncEnabled,
    },
    windows: {
      isMainWindow: deps.isMainWindow,
      isSyncWindow: deps.isSyncWindow,
      canHandleConflicts: sender => deps.isMainWindow(sender) || Boolean(deps.isOurWindow?.(sender)),
      isEditingElsewhere: deps.isEditingElsewhere,
    },
    lifecycle: {
      abortAndWaitCycle: async () => {
        state.cycleController?.abort();
        await state.activeSyncCycle;
      },
      startSyncServer: () => startSyncServer(state),
      syncDiscoveryLifecycle: () => syncDiscoveryLifecycle(state),
      scheduleSync: nudgeAfter => scheduleSync(state, nudgeAfter),
      runSyncCycle: async () => {
        // 手动请求到达时，正在执行的回合可能已经读完对端。等它结束，再拉取点击前的改动。
        const pending = state.activeSyncCycle;
        if (pending) {
          const signal = state.cycleController?.signal;
          await pending;
          signal?.throwIfAborted();
          state.peerBackoff.clear();
        }
        await runSyncCycle(state);
      },
      nudgePeersToPull: () => nudgePeersToPull(state),
      clearPeerBackoff: () => state.peerBackoff.clear(),
      refreshPendingCounts: () => refreshPendingCounts(state),
    },
    records: {
      conflictsDir: conflicts.conflictsDir,
      syncDeviceId: state.deviceId,
      syncStatus: state.status,
      listScheduleConflicts: () => conflicts.listScheduleConflicts(),
      readScheduleConflict: file => conflicts.readScheduleConflict(file),
      archiveConflict: async (file, reason) => {
        await conflicts.archiveConflict(file, reason, true);
        await conflicts.refreshScheduleCount();
      },
      readContentHistory: (): ContentHistoryEntry[] => conflicts.readContentHistory(),
      appendContentHistory: entry => conflicts.appendContentHistory(entry),
      failureState: () => failureState(state),
      isChangePushBusy: () => state.changePush?.busy() ?? false,
    },
  };
}

export function createLibrarySession(deps: SyncDependencies, identity: ReturnType<typeof runtimeIdentity>) {
  const { state, conflicts } = createSessionState(deps, identity);
  const { call, writeLog } = deps;
  state.changePush = createRuntimeChangePush(state);

  let garbageTimer: ReturnType<typeof setInterval> | undefined;
  let stopSharing: (() => Promise<void>) | undefined;
  let stopPairing: (() => void) | undefined;

  /** 在替换数据库前停止旧库的监听、延迟推送及在途同步。 */
  async function suspend() {
    clearInterval(garbageTimer);
    garbageTimer = undefined;
    const finishingShares = stopSharing?.();
    stopPairing?.();
    state.config.enabled = false;
    state.pendingNudge = false;
    clearTimeout(state.nextSync);
    clearTimeout(state.automaticSync);
    state.changePush?.stop();
    state.discovery?.close();
    state.discovery = undefined;
    state.cycleController?.abort();
    await Promise.all([startSyncServer(state), state.activeSyncCycle, finishingShares]);
  }

  async function loadSettings(isCurrent: () => boolean) {
    state.changePush?.stop();
    state.changePush = createRuntimeChangePush(state);
    // 配置与统计先读入本次快照，避免旧请求最后完成时改写新一轮的状态。
    const snapshot = { ...state, status: { ...state.status } };
    await readSyncSettings(snapshot);
    if (!isCurrent()) return;
    state.status.restoreChecks = snapshot.status.restoreChecks;
    const { config, deviceName, passphrase } = snapshot;
    // 旧库迁移以首个仍有效的前台库为准，后台租约和过期加载不能覆盖设备身份。
    if (deps.deviceProfile && !deps.deviceProfile.read()) {
      deps.deviceProfile.write({ name: deviceName, port: config.port, passphrase });
    }
    Object.assign(state, { config, deviceName, passphrase });
    await startSyncServer(state);
    if (!isCurrent()) return;
    syncDiscoveryLifecycle(state);

    await conflicts.listScheduleConflicts().catch(error => writeLog('sync:list-conflicts', error));
    if (!isCurrent()) return;
    await refreshSettingsConflicts(snapshot);
    if (!isCurrent()) return;
    await refreshPendingCounts(snapshot);
    if (!isCurrent()) return;
    const { settingsConflicts, dirtyContent, stagedOps, clearPending, clearDisputes, clearRatings, contentPending } =
      snapshot.status;
    Object.assign(state.status, {
      pendingCountsKnown: snapshot.status.pendingCountsKnown,
      pendingCount: snapshot.status.pendingCount,
      pendingBytes: snapshot.status.pendingBytes,
      settingsConflicts,
      dirtyContent,
      stagedOps,
      clearPending,
      clearDisputes,
      clearRatings,
      contentPending,
    });
    void state.retryShares?.();
    scheduleAutomaticSync(state);
    scheduleSync(state);

    // 已安装的周期独立于尝试中的加载：失败保留原周期，替换或挂起后拒绝已入队的旧回调。
    const collectGarbage = (): void => {
      if (garbageTimer !== installed) return;
      void call<{ nodes: number; versions: number; skipped: string; memory?: number }>('syncContentGc', {
        olderThanMs: 90 * 24 * 60 * 60 * 1000,
        requiredPeerIds: [
          ...new Set([
            ...sharedPeers(state).map(
              peer => state.devices.pinnedId(peer.address) ?? state.deviceIdByName.get(peer.name) ?? '',
            ),
            ...state.shares
              .list()
              .filter(row => row.sharedId === state.sharedId && row.status === 'accepted')
              .map(row => row.deviceId),
          ]),
        ],
      })
        .then(result => {
          if (result?.versions || result?.memory) writeLog(t('版本回收'), JSON.stringify(result));
        })
        .catch(error => writeLog('sync:content-gc', error));
    };
    const installed = setInterval(collectGarbage, 24 * 60 * 60 * 1000).unref();
    clearInterval(garbageTimer);
    garbageTimer = installed;
    collectGarbage();
  }

  async function refreshLibrarySyncState() {
    if ((deps.pauseOnOpen && librarySyncAllowed(state)) || (deps.globalPauseOnOpen && !deps.isGlobalPaused?.()))
      state.config.enabled = true;
    state.cycleController?.abort();
    await state.activeSyncCycle;
    state.status.connected = false;
    state.status.error = '';
    await startSyncServer(state);
    syncDiscoveryLifecycle(state);
    if (state.config.enabled && librarySyncAllowed(state)) scheduleSync(state);
  }

  function registerIpc(ipcMain: Pick<IpcMain, 'handle'>) {
    registerSyncIpc(ipcMain, toIpcContext(state, conflicts));
    stopSharing = registerShareIpc(ipcMain, state, () => scheduleSync(state));
    stopPairing = registerDeviceIpc(ipcMain, state, () => syncDiscoveryLifecycle(state));
  }

  return {
    state,
    registerIpc,
    loadSettings,
    suspend,
    refreshLibrarySyncState,
    notifyLocalChange: (action?: string) => notifyLocalChange(state, action),
    stopDiscovery: () => {
      state.changePush?.stop();
      state.discovery?.close();
    },
  };
}
