/** 同步服务装配入口：拼装共享状态、对端协议、回合调度与 IPC 通道。 */

import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import { createSessionState, readSyncSettings, syncPaths } from './session-data';
import type { createConflictFiles } from '../conflicts';
import { createBackgroundSync, type ManageCommand } from './background';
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
import {
  failureState,
  librarySyncAllowed,
  type RuntimeState,
  refreshPendingCounts,
  refreshSettingsConflicts,
  runtimeIdentity,
  type SyncDependencies,
} from './state-store';

export type { PeerSyncContext } from './peer-protocol';
export { isTransientSyncError, runSyncWithPeer } from './peer-protocol';
export { backoffDelay } from './round-scheduler';
export type { SyncConfigState, SyncStatus } from './state-store';

function toIpcContext(state: RuntimeState, conflicts: ReturnType<typeof createConflictFiles>): SyncIpcContext {
  const deps = state.deps;
  return {
    contentSync: deps.contentSync,
    config: {
      getConfig: () => state.config,
      effectivePeers: () => sharedPeers(state),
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
      runSyncCycle: () => runSyncCycle(state),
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

/** IPC 只注册一次，每次开库重新绑定。即便回到同一库，也不复用上一次的回调。 */
export function createSyncService(deps: SyncDependencies) {
  const identity = runtimeIdentity(deps, () => background?.changed());
  const background = deps.sharing?.background
    ? createBackgroundSync(deps, identity, deps.sharing.background)
    : undefined;
  type Handler = Parameters<IpcMain['handle']>[1];

  function open() {
    const id = deps.libraryId?.() ?? 'default';
    const paths = syncPaths(deps, id, deps.libraryRoot?.());
    let active = true;
    const check = () => {
      if (!active) throw Error(t('资料库正在切换。'));
    };
    const session = createLibrarySession(
      {
        ...deps,
        ...paths,
        libraryId: () => id,
        isLibrarySyncEnabled: () => active && !background?.paused(id) && (deps.isLibrarySyncEnabled?.() ?? true),
        isDatabaseRunning: () => active && deps.isDatabaseRunning(),
        waitForDatabase: async () => {
          check();
          await deps.waitForDatabase();
          check();
        },
        call: async <T = unknown>(action: string, payload?: unknown) => {
          check();
          const result = await deps.call<T>(action, payload);
          check();
          return result;
        },
      },
      identity,
    );
    const handlers = new Map<string, Handler>();
    session.registerIpc({
      handle: (name, fn) => {
        handlers.set(name, fn);
      },
    });
    return {
      session,
      handlers,
      check,
      retire: () => {
        active = false;
      },
    };
  }

  let current = open();
  let suspended = false;
  // 同一会话也可能重复加载；挂起即作废，不允许旧回执重新安装定时器。
  let loadGeneration = 0;
  async function manage(command: ManageCommand) {
    const owner = current;
    owner.check();
    if (!background) throw Error(t('无效请求。'));
    await background.manage(command);
    owner.check();
    if (
      command.action !== 'rescan' &&
      (!command.libraryId || command.libraryId === owner.session.state.deps.libraryId?.())
    )
      await owner.session.refreshLibrarySyncState();
    owner.check();
    return background.rows();
  }
  return {
    manage,
    withExclusiveLibrary: <T>(id: string, run: () => Promise<T>) =>
      background ? background.exclusive(id, run) : run(),
    registerIpc(ipc: Pick<IpcMain, 'handle'>) {
      if (background)
        ipc.handle('sync:manage', (event, command: ManageCommand) => {
          if (!deps.isSyncWindow?.(event.sender)) throw Error(t('无效请求。'));
          return manage(command);
        });
      for (const key of current.handlers.keys()) {
        ipc.handle(key, async (event, ...args) => {
          const owner = current;
          owner.check();
          const handler = owner.handlers.get(key);
          if (!handler) throw Error(t('无效请求。'));
          const result = await handler(event, ...args);
          owner.check();
          if (key === 'sync:status' && background)
            return { ...result, libraries: background.rows(), paused: background.globalPaused() };
          return result;
        });
      }
    },
    async suspend(nextId?: string) {
      loadGeneration++;
      suspended = true;
      current.retire();
      try {
        await Promise.all([background?.suspend(nextId), current.session.suspend()]);
      } finally {
        if (!nextId || !background) identity.verify.close();
      }
    },
    async loadSettings() {
      if (suspended) current = open();
      suspended = false;
      const owner = current;
      const generation = ++loadGeneration;
      const isCurrent = () => generation === loadGeneration;
      await background?.attach(owner.session.state);
      if (isCurrent()) await owner.session.loadSettings(isCurrent);
    },
    async refreshLibrarySyncState(id?: string) {
      await background?.reconcile();
      if (!id || id === current.session.state.deps.libraryId?.()) await current.session.refreshLibrarySyncState();
    },
    notifyLocalChange: (action?: string) => {
      if (!suspended) current.session.notifyLocalChange(action);
    },
    stopDiscovery: () => current.session.stopDiscovery(),
  };
}

function createLibrarySession(deps: SyncDependencies, identity: ReturnType<typeof runtimeIdentity>) {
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
