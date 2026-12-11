/** 资料库生命周期宿主：管理 Worker 启停、切换、快照、备份与同步服务。 */
import { app, dialog, type IpcMain } from 'electron';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { parseBuildIdentity } from '../../core/build-identity';
import { getLocale, t } from '../../core/i18n';
import type { TrashActions } from '../../data/contracts';
import { createSyncService } from '../../sync/runtime';
import { createBackupService, defaultBackupConfig } from '../backup';
import { DatabaseClient } from '../database-client';
import {
  createLibraryEntry,
  isLibrarySyncEnabled,
  readLibraryRegistry,
  registerLibraryAtPath,
  removeLibraryEntry,
  renameLibraryEntry,
  resolveLibraryPaths,
  setActiveLibrary,
  setLibrarySyncEnabled,
} from '../libraries';
import { registerSnapshotIpc } from '../main-requests';
import { existingLibrary, readStartupConfiguration, saveStartupConfiguration, showOnboarding } from '../onboarding';
import { migrateLibraryFolder, migrateStateFiles } from '../paths';
import { writeSnapshot } from '../snapshot';
import type { WindowHost } from '../window-host';
import { registerLibraryTransferIpc } from './transfer-ipc';

export interface LibraryHostOptions {
  baseDir: string;
  defaultDataDir: string;
  dataDirectoryOverride: string | undefined;
  stateDir: string;
  startupFile: string;
  writeLog: (label: string, error: unknown) => void;
}

export interface LibraryHost {
  getPaths: () => { dataDir: string; libraryDir: string; trashDir: string };
  isShuttingDown: () => boolean;
  setShuttingDown: (value: boolean) => void;
  activeDatabase: () => DatabaseClient;
  bootAndStartServices: (
    ipcMain: IpcMain,
    windows: WindowHost,
    ipc: {
      call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
      protectedCards: (except?: number) => Set<string>;
      setNotifyLocalChange: (fn: (action: string) => void) => void;
    },
  ) => Promise<boolean>;
  registerIpc: (
    ipcMain: IpcMain,
    windows: WindowHost,
    call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
  ) => void;
  shutdown: () => Promise<void>;
}

export function createLibraryHost(options: LibraryHostOptions): LibraryHost {
  const { baseDir, defaultDataDir, dataDirectoryOverride, stateDir, startupFile, writeLog } = options;
  let dataDir = dataDirectoryOverride || defaultDataDir;
  let libraryDir = join(dataDir, 'library');
  let trashDir = join(dataDir, 'trash');
  let database: DatabaseClient | undefined;
  let shuttingDown = false;
  let librarySwitching = false;
  let backupService: ReturnType<typeof createBackupService> | undefined;
  let syncService: ReturnType<typeof createSyncService> | undefined;
  let snapshotQueue = Promise.resolve();
  let broadcastMainFn: (channel: string, ...args: unknown[]) => void = () => {};

  function activeDatabase(): DatabaseClient {
    if (librarySwitching) throw Error(t('资料库正在切换。'));
    if (!database?.available) throw Error(t('资料库暂不可用。'));
    return database;
  }

  async function closeDatabase(): Promise<void> {
    const client = database;
    database = undefined;
    await client?.close();
  }

  async function bootDatabase(): Promise<void> {
    await mkdir(dataDir, { recursive: true });
    await mkdir(libraryDir, { recursive: true });
    const worker = new Worker(join(baseDir, 'worker.cjs'), {
      workerData: {
        libraryDir,
        trashDir,
        contentSync: true,
        locale: getLocale(),
        sourceVault: process.env.READING_SOURCE_VAULT,
      },
    });
    const client = new DatabaseClient(worker, error => {
      writeLog(t('资料库进程'), error);
      if (!shuttingDown) broadcastMainFn('reading:storage-error', error.message);
    });
    database = client;
    try {
      await client.ready;
    } catch (error) {
      await closeDatabase().catch(() => {});
      throw error;
    }
  }

  function withSnapshot<T>(run: () => Promise<T>): Promise<T> {
    const work = snapshotQueue.then(async () => {
      if (shuttingDown || librarySwitching) throw Error(t('资料库正在关闭或重启。'));
      await activeDatabase().ready;
      return run();
    });
    snapshotQueue = work.then(
      () => {},
      () => {},
    );
    return work;
  }

  const exportSnapshot = (destination: string) => withSnapshot(() => writeSnapshot(libraryDir, destination));

  function registerIpc(
    ipcMain: IpcMain,
    windows: WindowHost,
    call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
  ): void {
    broadcastMainFn = windows.broadcastMain;

    ipcMain.handle('reading:libraries-list', event => {
      if (!windows.isOurWindow(event.sender)) throw Error(t('无效请求。'));
      return readLibraryRegistry(stateDir);
    });

    ipcMain.handle('reading:libraries-create', async (event, name: unknown, customPath: unknown) => {
      const owner = windows.windowOf(event.sender);
      if (!owner || typeof name !== 'string') throw Error(t('无效请求。'));
      let targetPath: string | undefined;
      if (customPath === '__pick__') {
        const picked = await dialog.showOpenDialog(owner, {
          title: t('选择新资料库的存储文件夹'),
          defaultPath: dataDir,
          properties: ['openDirectory', 'createDirectory'],
        });
        if (picked.canceled || !picked.filePaths[0]) {
          return { registry: readLibraryRegistry(stateDir), created: undefined, cancelled: true };
        }
        targetPath = picked.filePaths[0];
      } else if (typeof customPath === 'string' && customPath.trim()) {
        targetPath = customPath.trim();
      }
      return createLibraryEntry(stateDir, dataDir, name, targetPath);
    });

    ipcMain.handle('reading:libraries-open-folder', async (event, folderPath: unknown) => {
      const owner = windows.windowOf(event.sender);
      if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
      const selected =
        typeof folderPath === 'string' && folderPath.trim()
          ? folderPath.trim()
          : (
              await dialog.showOpenDialog(owner, {
                title: t('选择已有的 Kasaneri 资料库文件夹'),
                properties: ['openDirectory'],
              })
            ).filePaths[0];
      if (!selected) return { ok: false, cancelled: true };
      const result = registerLibraryAtPath(stateDir, dataDir, selected, undefined, true);
      return { ok: true, ...result };
    });

    ipcMain.handle('reading:libraries-rename', (event, id: unknown, name: unknown) => {
      if (!windows.isOurWindow(event.sender) || typeof id !== 'string' || typeof name !== 'string')
        throw Error(t('无效请求。'));
      return renameLibraryEntry(stateDir, id, name);
    });

    ipcMain.handle('reading:libraries-set-sync', async (event, id: unknown, enabled: unknown) => {
      if (!windows.isOurWindow(event.sender) || typeof id !== 'string' || typeof enabled !== 'boolean') {
        throw Error(t('无效请求。'));
      }
      const result = setLibrarySyncEnabled(stateDir, id, enabled);
      if (result.registry.activeId === id) {
        await syncService?.refreshLibrarySyncState();
      }
      return result;
    });

    ipcMain.handle('reading:libraries-remove', (event, id: unknown) => {
      if (!windows.isOurWindow(event.sender) || typeof id !== 'string') throw Error(t('无效请求。'));
      return removeLibraryEntry(stateDir, dataDir, id);
    });

    ipcMain.handle('reading:libraries-switch', async (event, id: unknown) => {
      if (!windows.isOurWindow(event.sender) || typeof id !== 'string') throw Error(t('无效请求。'));
      const current = readLibraryRegistry(stateDir);
      if (current.activeId === id) return current;
      const targetEntry = current.libraries.find(entry => entry.id === id);
      if (!targetEntry) throw Error(t('资料库不存在。'));
      if (shuttingDown || librarySwitching) throw Error(t('资料库正在切换。'));

      const previousId = current.activeId;
      const previousLibraryDir = libraryDir;
      const previousTrashDir = trashDir;
      librarySwitching = true;
      try {
        windows.closeExtraWindowsForSwitch();
        await snapshotQueue;
        await backupService?.stop();
        await closeDatabase();
        const nextPaths = resolveLibraryPaths(dataDir, targetEntry);
        libraryDir = nextPaths.libraryDir;
        trashDir = nextPaths.trashDir;
        const next = setActiveLibrary(stateDir, id);
        await bootDatabase();
        librarySwitching = false;
        await syncService?.loadSettings();
        await backupService?.loadSettings();
        backupService?.start();
        setTimeout(() => {
          const win = windows.getMainWindow();
          if (win && !win.isDestroyed()) win.webContents.reloadIgnoringCache();
        }, 30);
        return next;
      } catch (error) {
        libraryDir = previousLibraryDir;
        trashDir = previousTrashDir;
        try {
          setActiveLibrary(stateDir, previousId);
          await bootDatabase();
          librarySwitching = false;
          await syncService?.loadSettings();
          await backupService?.loadSettings();
          backupService?.start();
        } catch {
          librarySwitching = false;
        }
        throw error;
      }
    });

    registerLibraryTransferIpc(ipcMain, {
      stateDir,
      getPaths: () => ({ dataDir, libraryDir }),
      windows,
      withSnapshot,
      call,
      notifyLocalChange: action => syncService?.notifyLocalChange(action),
    });

    registerSnapshotIpc({
      libraryDir: () => libraryDir,
      windows: {
        windowOf: windows.windowOf,
        isWorkspaceWindow: windows.isWorkspaceWindow,
      },
      snapshot: {
        withSnapshot,
        exportSnapshot,
        isShuttingDown: () => shuttingDown,
        isLibrarySwitching: () => librarySwitching,
        setLibrarySwitching: value => {
          librarySwitching = value;
        },
      },
      host: {
        closeDatabase,
        bootDatabase,
        writeLog,
        relaunch: () => {
          setTimeout(() => {
            app.relaunch();
            app.exit(0);
          }, 600);
        },
      },
    });
  }

  async function bootAndStartServices(
    ipcMain: IpcMain,
    windows: WindowHost,
    ipc: {
      call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
      protectedCards: (except?: number) => Set<string>;
      setNotifyLocalChange: (fn: (action: string) => void) => void;
    },
  ): Promise<boolean> {
    const managedStartup = process.platform === 'win32' && !dataDirectoryOverride;
    let startup = managedStartup ? readStartupConfiguration(startupFile) : null;
    if (startup) {
      dataDir = startup.dataDir;
      libraryDir = join(dataDir, 'library');
      trashDir = join(dataDir, 'trash');
      migrateStateFiles(dataDir, stateDir);
    }
    migrateLibraryFolder(dataDir, join(dataDir, 'library'));
    let initialRegistry = readLibraryRegistry(stateDir);
    let activeEntry =
      initialRegistry.libraries.find(item => item.id === initialRegistry.activeId) ?? initialRegistry.libraries[0];
    let activePaths = resolveLibraryPaths(dataDir, activeEntry ?? 'default');
    const activeHasDb = existsSync(join(activePaths.libraryDir, 'library.sqlite'));
    if (managedStartup && !activeHasDb && !startup?.initialOptions) {
      startup = await showOnboarding(defaultDataDir);
      if (!startup) return false;
      saveStartupConfiguration(startupFile, startup);
      if (!existingLibrary(dataDir)) {
        dataDir = startup.dataDir;
        migrateStateFiles(dataDir, stateDir);
        migrateLibraryFolder(dataDir, join(dataDir, 'library'));
      }
      const registered = registerLibraryAtPath(stateDir, dataDir, startup.dataDir);
      initialRegistry = setActiveLibrary(stateDir, registered.entry.id);
      activeEntry = registered.entry;
      activePaths = resolveLibraryPaths(dataDir, activeEntry);
    }
    libraryDir = activePaths.libraryDir;
    trashDir = activePaths.trashDir;
    await bootDatabase();
    if (startup?.initialOptions) {
      const { backup, sync } = startup.initialOptions;
      await ipc.call('settingSet', {
        key: 'backupSettings',
        value: { ...defaultBackupConfig, enabled: backup, folder: join(dataDir, 'backups') },
      });
      await ipc.call('settingSet', {
        key: 'syncSettings',
        value: { enabled: sync, startEnabled: sync, port: 38641, peers: [] },
      });
      saveStartupConfiguration(startupFile, { dataDir });
    }
    const buildIdentity = (() => {
      try {
        return parseBuildIdentity(JSON.parse(readFileSync(join(baseDir, 'manifest.json'), 'utf8')));
      } catch {
        return null;
      }
    })();
    const createdSyncService = createSyncService({
      contentSync: true,
      call: ipc.call,
      waitForDatabase: async () => activeDatabase().ready,
      dataDir,
      stateDir,
      writeLog,
      getVersion: () => app.getVersion(),
      getBuild: () => buildIdentity,
      isDatabaseRunning: () => Boolean(database?.available) && !librarySwitching,
      isLibrarySyncEnabled: () => isLibrarySyncEnabled(readLibraryRegistry(stateDir)),
      isMainWindow: sender => {
        const owner = windows.windowOf(sender);
        return !!owner && windows.isWorkspaceWindow(owner);
      },
      isOurWindow: windows.isOurWindow,
      isEditingElsewhere: (sender, nodeId) => ipc.protectedCards(sender.id).has(nodeId),
    });
    syncService = createdSyncService;
    createdSyncService.registerIpc(ipcMain);
    ipc.setNotifyLocalChange(action => createdSyncService.notifyLocalChange(action));
    await createdSyncService.loadSettings();

    backupService = createBackupService({
      dataDir,
      call: ipc.call,
      isOurWindow: windows.isOurWindow,
      exportSnapshot,
      chooseFolder: () => windows.pickDirectory(t('选择备份文件夹'), true),
    });
    backupService.registerIpc(ipcMain);
    await backupService.loadSettings();
    backupService.start();

    const runTrashCleanup = () => {
      void ipc
        .call<TrashActions['trashCleanup']['output']>('trashCleanup')
        .then(result => {
          if (result.purged > 0) createdSyncService.notifyLocalChange('trashCleanup');
        })
        .catch(() => {});
    };
    runTrashCleanup();
    setInterval(runTrashCleanup, 6 * 3600 * 1000);
    return true;
  }

  async function shutdown(): Promise<void> {
    await backupService?.stop();
    await snapshotQueue;
    await closeDatabase().catch(error => writeLog(t('资料库进程'), error));
  }

  return {
    getPaths: () => ({ dataDir, libraryDir, trashDir }),
    isShuttingDown: () => shuttingDown,
    setShuttingDown: value => {
      shuttingDown = value;
    },
    activeDatabase,
    bootAndStartServices,
    registerIpc,
    shutdown,
  };
}
