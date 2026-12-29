/** 启动阶段装配同步服务、强制同步恢复标记、备份 IPC 与定时垃圾桶清理。 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { deviceProfileStore } from './device-profile';
import { app, safeStorage, type IpcMain } from 'electron';
import { parseBuildIdentity } from '../../core/build-identity';
import { t } from '../../core/i18n';
import { configureSyncCategory, createSyncService } from '../../sync/runtime';
import { backupLocations } from '../backup-extras';
import { isLibrarySyncEnabled, readLibraryRegistry } from '../libraries';
import type { WindowHost } from '../window-host';
import { registerBackupIpc } from './backup-ipc';
import { startTrashCleanup } from './maintenance';
import type { registerRecovery } from './recovery';
import { createSharingHost } from './sharing';
import type { createLibraryWindows } from './workspaces';

export interface SyncBootstrapPaths {
  baseDir: string;
  stateDir: string;
  getDataDir: () => string;
  getLibraryDir: () => string;
  getTrashDir: () => string;
  getNamedRoot: () => string | undefined;
}

export interface SyncBootstrapRuntime {
  isBusy: () => boolean;
  isDatabaseRunning: () => boolean;
  waitForDatabase: () => Promise<void>;
  workspaces: () => ReturnType<typeof createLibraryWindows> | undefined;
  restoreChannel: ReturnType<typeof registerRecovery>;
  withSnapshot: <T>(work: () => Promise<T>) => Promise<T>;
}

export interface SyncBootstrapIpc {
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  protectedCards: (except?: number) => Set<string>;
  setNotifyLocalChange: (fn: (action: string) => void) => void;
}

export interface SyncBootstrapHandle {
  service: ReturnType<typeof createSyncService>;
  startDeferred: () => Promise<void>;
  scheduleAfterPaint: (
    isShuttingDown: () => boolean,
    writeLog: (label: string, error: unknown) => void,
  ) => Promise<void>;
}

/** 先同步注册同步与备份 IPC（默认暂停态），将耗时设置加载、恢复标记与垃圾桶清理延后至首屏后异步执行。 */
export function prepareSyncAndBackupServices(
  ipcMain: IpcMain,
  windows: WindowHost,
  ipc: SyncBootstrapIpc,
  paths: SyncBootstrapPaths,
  runtime: SyncBootstrapRuntime,
  writeLog: (label: string, error: unknown) => void,
): SyncBootstrapHandle {
  const { baseDir, stateDir } = paths;
  const buildIdentity = (() => {
    try {
      return parseBuildIdentity(JSON.parse(readFileSync(join(baseDir, 'manifest.json'), 'utf8')));
    } catch {
      return null;
    }
  })();
  const category = !app.isPackaged || process.env.READING_DATA_DIR ? 'test' : 'formal';
  configureSyncCategory(category);
  const createdSyncService = createSyncService({
    deviceProfile: deviceProfileStore(stateDir, category, safeStorage),
    restore: runtime.restoreChannel,
    sharing: createSharingHost({
      workspace: entry => runtime.workspaces()?.background(entry),
      stateDir,
      dataDir: paths.getDataDir,
      baseDir,
      pick: () => windows.pickDirectory(t('选择资料库存放路径'), true),
      isBusy: runtime.isBusy,
    }),
    contentSync: true,
    requirePriorityScale: true,
    globalPauseOnOpen: true,
    call: ipc.call,
    waitForDatabase: runtime.waitForDatabase,
    dataDir: paths.getDataDir(),
    stateDir,
    writeLog,
    getVersion: () => app.getVersion(),
    getBuild: () => buildIdentity,
    isDatabaseRunning: runtime.isDatabaseRunning,
    libraryRoot: paths.getNamedRoot,
    libraryId: () => readLibraryRegistry(stateDir).activeId,
    isSyncWindow: windows.isSyncWindow,
    isLibrarySyncEnabled: () => isLibrarySyncEnabled(readLibraryRegistry(stateDir)),
    isMainWindow: sender => {
      const owner = windows.windowOf(sender);
      return !!owner && windows.isWorkspaceWindow(owner);
    },
    isOurWindow: windows.isOurWindow,
    isEditingElsewhere: (sender, nodeId) => ipc.protectedCards(sender.id).has(nodeId),
  });
  createdSyncService.registerIpc(ipcMain);
  ipc.setNotifyLocalChange(action => createdSyncService.notifyLocalChange(action));

  registerBackupIpc(ipcMain, {
    windows,
    current: () => {
      if (runtime.isBusy()) throw Error(t('资料库正在切换。'));
      const registry = readLibraryRegistry(stateDir);
      const entry = registry.libraries.find(item => item.id === registry.activeId);
      if (!entry) throw Error(t('资料库不存在。'));
      return {
        ...entry,
        library: paths.getLibraryDir(),
        locations: backupLocations(entry, stateDir, paths.getDataDir(), paths.getTrashDir()),
      };
    },
    call: ipc.call,
    snapshot: runtime.withSnapshot,
    paused: createdSyncService.withPausedLibrary,
  });

  let started: Promise<void> | undefined;
  const startDeferred = (): Promise<void> =>
    (started ??= (async () => {
      await runtime.waitForDatabase();
      await createdSyncService.loadSettings();
      // 冷启动一律保持暂停，旧版强制同步留下的标记不构成恢复授权。
      startTrashCleanup(ipc.call, action => createdSyncService.notifyLocalChange(action));
    })());

  return {
    service: createdSyncService,
    startDeferred,
    scheduleAfterPaint: (isShuttingDown, log) =>
      new Promise(resolve => {
        setImmediate(() => {
          if (isShuttingDown()) resolve();
          else
            void startDeferred()
              .catch(error => {
                if (!isShuttingDown()) log(t('同步'), error);
              })
              .finally(resolve);
        });
      }),
  };
}

export async function startSyncAndBackupServices(
  ipcMain: IpcMain,
  windows: WindowHost,
  ipc: SyncBootstrapIpc,
  paths: SyncBootstrapPaths,
  runtime: SyncBootstrapRuntime,
  writeLog: (label: string, error: unknown) => void,
): Promise<ReturnType<typeof createSyncService>> {
  const { service, startDeferred } = prepareSyncAndBackupServices(ipcMain, windows, ipc, paths, runtime, writeLog);
  await startDeferred();
  return service;
}
