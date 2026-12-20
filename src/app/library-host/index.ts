/** 资料库生命周期宿主：管理 Worker 启停、切换、快照、备份与同步服务。 */

import { checkBeforeOpen } from './read-only';
import { readFileSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { app, dialog, type IpcMain } from 'electron';
import { parseBuildIdentity } from '../../core/build-identity';
import { getLocale, t } from '../../core/i18n';
import { monitorMain, startTrashCleanup } from './maintenance';
import { createSyncService } from '../../sync/runtime';
import { registerBackupIpc } from './backup-ipc';
import { backupLocations } from '../backup-extras';
import { DatabaseClient } from '../database-client';
import {
  checkedLibraryPaths,
  createLibraryEntry,
  isLibrarySyncEnabled,
  previewLibraryMigration,
  readLibraryRegistry,
  registerLibraryAtPath,
  removeLibraryEntry,
  renameLibraryEntry,
  setActiveLibrary,
} from '../libraries';
import { requireLibraryName } from '../library-identity';
import { registerLibraryManager, recoverLibraryMove } from './manager';
import { registerRecovery } from './recovery';
import { readStartupConfiguration, saveStartupConfiguration, showOnboarding } from '../onboarding';
import { usesLibraryChooser } from '../paths';
import { prepareLibraryStartup } from '../startup-library';
import { prepareLibraryV48 } from '../open-library-v48';
import { writeSnapshot } from '../snapshot';
import type { WindowHost } from '../window-host';
import { createLibraryWindows, type WorkspaceIpcFactory } from './workspaces';
import { createSharingHost } from './sharing';
import { registerLibraryTransferIpc, type TransferIpcContext } from './transfer-ipc';

export interface LibraryHostOptions {
  createIpcHost: WorkspaceIpcFactory;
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
  registerIpc: (ipcMain: IpcMain, windows: WindowHost, ipc: TransferIpcContext['services']) => void;
  shutdown: () => Promise<void>;
}

export function createLibraryHost(options: LibraryHostOptions): LibraryHost {
  const { baseDir, defaultDataDir, dataDirectoryOverride, stateDir, startupFile, writeLog } = options;
  let dataDir = dataDirectoryOverride || defaultDataDir;
  let libraryDir = join(dataDir, 'library');
  let trashDir = join(dataDir, 'trash');
  let flushArchives: (() => Promise<void>) | undefined;
  let database: DatabaseClient | undefined;
  let shuttingDown = false;
  let librarySwitching = false;
  let namedRoot: string | undefined;
  // 新库加载服务时已允许访问数据库，但切换尚未完成，仍需防止再次切库。
  let switchInProgress = false;
  let workspaces: ReturnType<typeof createLibraryWindows> | undefined;
  let syncService: ReturnType<typeof createSyncService> | undefined;
  let restoreChannel: ReturnType<typeof registerRecovery>;
  let snapshotQueue = Promise.resolve();
  let broadcastMainFn: (channel: string, ...args: unknown[]) => void = () => {};

  function activeDatabase(): DatabaseClient {
    if (librarySwitching) throw Error(t('资料库正在切换。'));
    if (!database?.available) throw Error(t('资料库暂不可用。'));
    return database;
  }

  async function closeDatabase(): Promise<void> {
    const client = database;
    await flushArchives?.();
    flushArchives = undefined;
    database = undefined;
    await client?.close();
  }

  async function bootDatabase(): Promise<void> {
    await mkdir(libraryDir, { recursive: true });
    await prepareLibraryV48(libraryDir, join(stateDir, 'upgrade-snapshots'), trashDir);
    const worker = new Worker(join(baseDir, 'worker.cjs'), {
      workerData: {
        libraryDir,
        trashDir,
        expectedSchema: 48,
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
      flushArchives = monitorMain(stateDir, dataDir, libraryDir, trashDir, writeLog);
    } catch (error) {
      await closeDatabase().catch(() => {});
      throw error;
    }
  }

  function withSnapshot<T>(run: () => Promise<T>): Promise<T> {
    const work = snapshotQueue.then(async () => {
      if (shuttingDown || librarySwitching || switchInProgress) throw Error(t('资料库正在关闭或重启。'));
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
    { call, prepareCardMove }: TransferIpcContext['services'],
  ): void {
    broadcastMainFn = windows.broadcastMain;
    const secondary = createLibraryWindows(
      ipcMain,
      options.createIpcHost,
      () => ({
        owner: activeDatabase(),
        path: libraryDir,
        libraryId: readLibraryRegistry(stateDir).activeId,
      }),
      {
        sync: () => syncService,
        baseDir,
        stateDir,
        dataDir: () => dataDir,
        primary: windows,
        writeLog,
        locks: { snapshot: withSnapshot, target: withTarget },
      },
    );
    workspaces = secondary;

    ipcMain.handle('reading:libraries-create', async (event, name: unknown, customPath: unknown) => {
      const owner = windows.windowOf(event.sender);
      if (!owner || typeof name !== 'string') throw Error(t('无效请求。'));
      requireLibraryName(name);
      let targetPath: string | undefined;
      if (customPath === '__pick__') {
        const picked = await dialog.showOpenDialog(owner, {
          title: t('选择存放新库的父文件夹'),
          defaultPath: namedRoot ? dirname(namedRoot) : dirname(dataDir),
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

    ipcMain.handle('reading:libraries-preview', async (event, id: unknown, name: unknown) => {
      const host = secondary.owner(event.sender) ?? windows;
      const owner = host.windowOf(event.sender);
      if (!owner || !host.isWorkspaceWindow(owner) || typeof id !== 'string' || typeof name !== 'string')
        throw Error(t('无效请求。'));
      const plan = previewLibraryMigration(stateDir, dataDir, id, name);
      await dialog.showMessageBox(owner, {
        type: 'info',
        message: t('旧库迁移预览'),
        detail: t('原目录：{0}\n目标目录：{1}\n只预览，不会搬动或修改旧库。', plan.source.libraryDir, plan.target),
      });
    });

    ipcMain.handle('reading:libraries-rename', async (event, id: unknown, name: unknown) => {
      if (!windows.isOurWindow(event.sender) || typeof id !== 'string' || typeof name !== 'string')
        throw Error(t('无效请求。'));
      requireLibraryName(name);
      if (readLibraryRegistry(stateDir).activeId !== id) throw Error(t('无效请求。'));
      const registry = await changeLibrary(id, name);
      const entry = registry.libraries.find(item => item.id === id);
      return { registry, entry };
    });

    ipcMain.handle(
      'reading:libraries-remove',
      (event, id: unknown, mode: unknown, sharedId: unknown, path: unknown) => {
        if (
          (!windows.isOurWindow(event.sender) && !secondary.owner(event.sender)) ||
          typeof id !== 'string' ||
          (mode !== 'detach' && mode !== 'delete') ||
          typeof sharedId !== 'string' ||
          (path !== undefined && typeof path !== 'string')
        )
          throw Error(t('无效请求。'));
        return withTarget(id, async () => removeLibraryEntry(stateDir, dataDir, id, mode, { sharedId, path }));
      },
    );

    ipcMain.handle('reading:libraries-switch', async (event, id: unknown) => {
      if (!windows.isOurWindow(event.sender) || typeof id !== 'string') throw Error(t('无效请求。'));
      if (await secondary.settled()) {
        await secondary.open(id);
        return readLibraryRegistry(stateDir);
      }
      return changeLibrary(id);
    });

    async function startSelectedLibrary() {
      await bootDatabase();
      librarySwitching = false;
      await syncService?.loadSettings();
    }

    async function changeLibrary(id: string, renameTo?: string) {
      if (shuttingDown || librarySwitching || switchInProgress) throw Error(t('资料库正在切换。'));
      const current = readLibraryRegistry(stateDir);
      if (current.activeId === id && !renameTo && database?.available) return current;
      const targetEntry = current.libraries.find(entry => entry.id === id);
      if (!targetEntry) throw Error(t('资料库不存在。'));

      const check = checkedLibraryPaths(dataDir, current, id);
      if (renameTo && targetEntry.layout !== 'named') throw Error(t('旧库迁移预览'));
      const previousDataDir = dataDir;
      const previousRoot = namedRoot;
      let renamed = false;
      const previousId = current.activeId;
      const previousLibraryDir = libraryDir;
      const previousTrashDir = trashDir;
      switchInProgress = true;
      let finish: ((committed: boolean) => void) | undefined;
      let committed = false;
      try {
        await snapshotQueue;
        if (!(await checkBeforeOpen(check.libraryDir, stateDir, dataDir))) return current;
        if (shuttingDown || librarySwitching) throw Error(t('资料库正在关闭或重启。'));
        if (await secondary.settled()) throw Error(t('资料库正在切换。'));
        finish = await windows.prepareLibrarySwitch();
        librarySwitching = true;
        await syncService?.suspend(id);
        await closeDatabase();
        const next = renameTo
          ? renameLibraryEntry(stateDir, id, renameTo, dataDir).registry
          : setActiveLibrary(stateDir, id);
        renamed = Boolean(renameTo);
        const nextPaths = checkedLibraryPaths(dataDir, next, id);
        const active = next.libraries.find(item => item.id === id);
        namedRoot = active?.layout === 'named' ? active.path : undefined;
        if (renamed && id === 'default' && namedRoot) {
          dataDir = namedRoot;
          saveStartupConfiguration(startupFile, { dataDir });
        }
        libraryDir = nextPaths.libraryDir;
        trashDir = nextPaths.trashDir;
        await startSelectedLibrary();
        committed = true;
        return next;
      } catch (error) {
        if (!finish) throw error;
        librarySwitching = true;
        await syncService?.suspend(previousId).catch(problem => writeLog(t('同步'), problem));
        await closeDatabase().catch(problem => writeLog(t('资料库进程'), problem));
        try {
          if (renamed) renameLibraryEntry(stateDir, id, targetEntry.name, dataDir);
          if (dataDir !== previousDataDir) {
            dataDir = previousDataDir;
            saveStartupConfiguration(startupFile, { dataDir });
          }
          namedRoot = previousRoot;
          libraryDir = previousLibraryDir;
          trashDir = previousTrashDir;
          setActiveLibrary(stateDir, previousId);
          await startSelectedLibrary();
        } catch (rollbackError) {
          librarySwitching = false;
          writeLog(t('资料库进程'), error);
          writeLog(t('资料库进程'), rollbackError);
          throw new Error(t('切换资料库失败，原资料库也未能完整恢复。请检查日志后重试。'), {
            cause: new AggregateError([error, rollbackError]),
          });
        }
        throw error;
      } finally {
        switchInProgress = false;
        finish?.(committed);
      }
    }

    function withTarget<T>(id: string, run: () => Promise<T>) {
      return withSnapshot(() => {
        if (secondary.has(id)) throw Error(t('请先关闭这个资料库的窗口。'));
        return secondary.exclusive(id, run);
      });
    }

    registerLibraryManager(ipcMain, { stateDir, dataDir: () => dataDir, windows, withTarget, withSnapshot });
    registerLibraryTransferIpc(ipcMain, {
      stateDir,
      getPaths: () => ({ dataDir, libraryDir }),
      windows: {
        windowOf: windows.windowOf,
        isWorkspaceWindow: windows.isWorkspaceWindow,
        getMainWindow: windows.getMainWindow,
        broadcastMain: windows.broadcastMain,
      },
      locks: { snapshot: withSnapshot, target: withTarget },
      services: { call, prepareCardMove },
      notifyLocalChange: action => syncService?.notifyLocalChange(action),
    });

    restoreChannel = registerRecovery({
      pauseLibrary: async libraryId => {
        await syncService?.manage({ action: 'pause', libraryId });
      },
      forceTargets: shared => syncService?.forceTargets(shared) ?? [],
      stateDir,
      dataDir: () => dataDir,
      windows,
      libraryDir: () => libraryDir,
      withSnapshot,
      withTarget,
      exportSnapshot,
      pauseSync: async () => {
        const libraryId = readLibraryRegistry(stateDir).activeId;
        await syncService?.manage({ action: 'pause', libraryId });
        await syncService?.suspend(libraryId);
      },
      resumeSync: async () => syncService?.loadSettings(),
      isShuttingDown: () => shuttingDown,
      setLibrarySwitching: value => {
        librarySwitching = value;
      },
      closeDatabase,
      bootDatabase,
      writeLog,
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
    const managedStartup = usesLibraryChooser(process.platform, dataDirectoryOverride);
    const saved = managedStartup ? readStartupConfiguration(startupFile) : null;
    recoverLibraryMove(stateDir, saved?.dataDir ?? dataDir);
    const prepared = await prepareLibraryStartup(
      stateDir,
      dataDir,
      saved,
      managedStartup ? () => showOnboarding(defaultDataDir, stateDir) : undefined,
    );
    if (!prepared) return false;
    const { chosen, entry: activeEntry, paths: activePaths } = prepared;
    dataDir = prepared.dataDir;
    const startup = chosen ?? saved;
    if (chosen) saveStartupConfiguration(startupFile, chosen);
    namedRoot = activeEntry?.layout === 'named' ? activeEntry.path : undefined;
    libraryDir = activePaths.libraryDir;
    trashDir = activePaths.trashDir;
    if (!(await checkBeforeOpen(libraryDir, stateDir, dataDir, true))) return false;
    await bootDatabase();
    if (startup?.initialOptions) {
      const { sync } = startup.initialOptions;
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
      restore: restoreChannel,
      sharing: createSharingHost({
        workspace: entry => workspaces?.background(entry),
        stateDir,
        dataDir: () => dataDir,
        baseDir,
        pick: () => windows.pickDirectory(t('选择存放新库的父文件夹'), true),
        isBusy: () => shuttingDown || librarySwitching || switchInProgress,
      }),
      contentSync: true,
      requirePriorityScale: true,
      pauseOnOpen: true,
      call: ipc.call,
      waitForDatabase: async () => activeDatabase().ready,
      dataDir,
      stateDir,
      writeLog,
      getVersion: () => app.getVersion(),
      getBuild: () => buildIdentity,
      isDatabaseRunning: () => Boolean(database?.available) && !librarySwitching,
      libraryRoot: () => namedRoot,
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
    syncService = createdSyncService;
    createdSyncService.registerIpc(ipcMain);
    ipc.setNotifyLocalChange(action => createdSyncService.notifyLocalChange(action));
    await createdSyncService.loadSettings();

    registerBackupIpc(ipcMain, {
      windows,
      current: () => {
        if (shuttingDown || librarySwitching || switchInProgress) throw Error(t('资料库正在切换。'));
        const registry = readLibraryRegistry(stateDir);
        const entry = registry.libraries.find(item => item.id === registry.activeId);
        if (!entry) throw Error(t('资料库不存在。'));
        return { ...entry, library: libraryDir, locations: backupLocations(entry, stateDir, dataDir, trashDir) };
      },
      call: ipc.call,
      snapshot: withSnapshot,
      paused: createdSyncService.withPausedLibrary,
    });

    startTrashCleanup(ipc.call, action => createdSyncService.notifyLocalChange(action));
    return true;
  }

  async function shutdown(): Promise<void> {
    await syncService?.suspend().catch(error => writeLog(t('同步'), error));
    await snapshotQueue;
    await workspaces?.shutdown();
    await closeDatabase().catch(error => writeLog(t('资料库进程'), error));
  }

  return {
    getPaths: () => ({ dataDir: namedRoot ?? dataDir, libraryDir, trashDir }),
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
