/** 同步服务装配入口：拼装共享状态、对端协议、回合调度与 IPC 通道。 */
import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import { normalizePeers } from '../auth-transport';
import { createConflictFiles } from '../conflicts';
import { type ContentHistoryEntry, registerSyncIpc, type SyncIpcContext } from './ipc-bridge';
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
  createRuntimeState,
  failureState,
  librarySyncAllowed,
  refreshPendingCounts,
  refreshSettingsConflicts,
  type RuntimeState,
  type SyncDependencies,
  syncDefault,
} from './state-store';

export { backoffDelay } from './round-scheduler';
export { isTransientSyncError, runSyncWithPeer } from './peer-protocol';
export type { PeerSyncContext } from './peer-protocol';
export type { SyncConfigState, SyncStatus } from './state-store';

function toIpcContext(state: RuntimeState): SyncIpcContext {
  const deps = state.deps;
  return {
    contentSync: deps.contentSync,
    config: {
      getConfig: () => state.config,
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
    },
    database: {
      call: deps.call,
      waitForDatabase: deps.waitForDatabase,
      isDatabaseRunning: deps.isDatabaseRunning,
      isLibrarySyncEnabled: deps.isLibrarySyncEnabled,
    },
    windows: {
      isMainWindow: deps.isMainWindow,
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
      conflictsDir: state.conflicts!.conflictsDir,
      syncDeviceId: state.deviceId,
      syncStatus: state.status,
      listScheduleConflicts: () => state.conflicts!.listScheduleConflicts(),
      readScheduleConflict: file => state.conflicts!.readScheduleConflict(file),
      archiveConflict: (file, reason) => state.conflicts!.archiveConflict(file, reason),
      readContentHistory: (): ContentHistoryEntry[] => state.conflicts!.readContentHistory(),
      appendContentHistory: entry => state.conflicts!.appendContentHistory(entry),
      failureState: () => failureState(state),
      isChangePushBusy: () => state.changePush!.busy(),
    },
  };
}

export function createSyncService(deps: SyncDependencies) {
  const state = createRuntimeState(deps);
  const { dataDir, call, writeLog } = deps;
  state.conflicts = createConflictFiles({
    dataDir,
    call,
    writeLog,
    onConflictCount: count => {
      state.status.conflicts = count;
    },
  });
  state.changePush = createRuntimeChangePush(state);

  async function loadSettings() {
    const saved = await call<{ startEnabled?: boolean; port?: number; peers?: unknown }>('settingGet', {
      key: 'syncSettings',
    });
    const startEnabled = saved?.startEnabled ?? syncDefault.startEnabled;
    state.config = {
      enabled: startEnabled,
      startEnabled,
      port: saved?.port || syncDefault.port,
      peers: normalizePeers(saved?.peers),
    };

    try {
      const savedName = await call<string | null>('settingGet', { key: 'syncDeviceName' });
      if (savedName) state.deviceName = String(savedName);
    } catch (error) {
      writeLog('sync:load-device-name', error);
    }

    try {
      const secret = await call<{ pass?: string } | null>('settingGet', { key: 'syncSecret' });
      if (secret?.pass) state.passphrase = Buffer.from(secret.pass, 'base64').toString('utf8');
    } catch (error) {
      writeLog('sync:load-secret', error);
    }
    await startSyncServer(state);
    syncDiscoveryLifecycle(state);

    await state.conflicts!.listScheduleConflicts().catch(error => writeLog('sync:list-conflicts', error));

    await refreshSettingsConflicts(state);
    await refreshPendingCounts(state);
    scheduleAutomaticSync(state);
    scheduleSync(state);

    const collectGarbage = () => {
      void call<{ nodes: number; versions: number; skipped: string; memory?: number }>('syncContentGc', {
        olderThanMs: 90 * 24 * 60 * 60 * 1000,
        requiredPeerIds: state.config.peers.map(peer => state.deviceIdByName.get(peer.name) || ''),
      })
        .then(result => {
          if (result?.versions || result?.memory) writeLog(t('版本回收'), JSON.stringify(result));
        })
        .catch(error => writeLog('sync:content-gc', error));
    };
    collectGarbage();
    setInterval(collectGarbage, 24 * 60 * 60 * 1000).unref();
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
    registerSyncIpc(ipcMain, toIpcContext(state));
  }

  return {
    registerIpc,
    loadSettings,
    refreshLibrarySyncState,
    notifyLocalChange: (action?: string) => notifyLocalChange(state, action),
    stopDiscovery: () => {
      state.changePush!.stop();
      state.discovery?.close();
    },
  };
}
