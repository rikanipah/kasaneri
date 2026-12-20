import { watchArchives } from '../archives';
/** 多库工作区生命周期、独立浏览器与同步窗口的按库请求路由。 */
import { checkBeforeOpen } from './read-only';
import { registerInventory } from './inventory';
import { registerSyncStorage } from './sync-storage';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { session, type IpcMain, type BrowserWindow, type WebContents } from 'electron';
import { getLocale, t } from '../../core/i18n';
import type { LibraryEntry } from '../../core/model';
import { assetHandler } from '../assets';
import { registerBackupIpc } from './backup-ipc';
import { backupLocations } from '../backup-extras';
import { DatabaseClient } from '../database-client';
import { setLibrarySyncEnabled, checkedLibraryPaths, readLibraryRegistry, isLibrarySyncEnabled } from '../libraries';
import { LocalUiState } from '../local-state';
import { prepareLibraryV48 } from '../open-library-v48';

import { createWindowHost, type WindowHost } from '../window-host';
import { registerLibraryManager } from './manager';
import { registerLibraryTransferIpc, type TransferIpcContext } from './transfer-ipc';

import type { createSyncService } from '../../sync/runtime';
export type WorkspaceIpcFactory = (options: {
  windows: WindowHost;
  uiState: LocalUiState;
  getPaths: () => { dataDir: string; libraryDir: string };
  activeDatabase: () => DatabaseClient;
  writeLog: (label: string, error: unknown) => void;
  isShuttingDown: () => boolean;
}) => TransferIpcContext['services'] & {
  protectedCards: (except?: number) => Set<string>;
  closeTerminals: () => void;
  registerIpc: (ipc: IpcMain) => void;
};

interface Options {
  sync: () => ReturnType<typeof createSyncService> | undefined;
  baseDir: string;
  stateDir: string;
  dataDir: () => string;
  primary: WindowHost;
  writeLog: (label: string, error: unknown) => void;
  locks: TransferIpcContext['locks'];
}

async function activate(host: WindowHost) {
  const existing = host.getMainWindow();
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return;
  }
  const win = host.createWorkspaceWindow(false);
  host.setMainWindow(win);
  try {
    await host.loadWorkspace(win);
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

// 每个库只有一个数据库所有者。后台同步借用该连接，退出窗口时先回收后台任务。
export function createLibraryWindows(
  ipcMain: IpcMain,
  createIpcHost: WorkspaceIpcFactory,
  current: Parameters<typeof registerSyncStorage>[2],
  options: Options,
) {
  const { baseDir, stateDir, dataDir, primary, writeLog, locks } = options;
  const exclusive = <T>(id: string, run: () => Promise<T>) => {
    const service = options.sync();
    return service ? service.withExclusiveLibrary(id, run) : run();
  };
  const sessions = new Map<string, Awaited<ReturnType<typeof start>>>();
  const closing = new Map<string, Promise<void>>();

  async function start(entry: LibraryEntry) {
    const { id, sharedId } = entry;
    const paths = checkedLibraryPaths(dataDir(), readLibraryRegistry(stateDir), id);
    if (!(await checkBeforeOpen(paths.libraryDir, stateDir, dataDir()))) throw Error(t('只读恢复'));
    await prepareLibraryV48(paths.libraryDir, join(stateDir, 'upgrade-snapshots'), paths.trashDir);
    const worker = new Worker(join(baseDir, 'worker.cjs'), {
      workerData: { ...paths, expectedSchema: 48, contentSync: true, locale: getLocale() },
    });
    const db = new DatabaseClient(worker, error => writeLog(t('资料库进程'), error));
    const partition = 'library-' + sharedId;
    const profile = session.fromPartition(partition);
    const windows = createWindowHost(baseDir, { partition, bind, openSync: primary.openSync });
    const ipc = createIpcHost({
      windows,
      uiState: new LocalUiState(join(stateDir, 'workspaces', sharedId)),
      getPaths: () => ({ ...paths, dataDir: entry.path ?? dataDir() }),
      activeDatabase: () => db,
      writeLog,
      isShuttingDown: () => closing.has(id),
    });
    const registry = () => ({ ...readLibraryRegistry(stateDir), activeId: id });
    function bind(win: BrowserWindow) {
      const scope = win.webContents.ipc;
      windows.registerIpc(scope);
      options.sync()?.registerConflictBrowser(scope, entry, {
        isOurWindow: windows.isOurWindow,
        isEditingElsewhere: (sender, nodeId) => ipc.protectedCards(sender.id).has(nodeId),
      });
      ipc.registerIpc(scope);
      registerBackupIpc(scope, {
        windows,
        current: () => {
          const item = registry().libraries.find(row => row.id === id);
          if (!item || closing.has(id) || item.sharedId !== sharedId || item.path !== entry.path)
            throw Error(t('资料库正在切换。'));
          return {
            ...item,
            library: paths.libraryDir,
            locations: backupLocations(item, stateDir, dataDir(), paths.trashDir),
          };
        },
        call: ipc.call,
        snapshot: locks.snapshot,
        paused: (key, run) => {
          const service = options.sync();
          if (!service) throw Error(t('资料库正在切换。'));
          return service.withPausedLibrary(key, run);
        },
      });
      scope.handle('reading:libraries-list', registry);
      scope.handle('reading:libraries-switch', async (_, target: unknown) => {
        if (typeof target !== 'string') throw Error(t('无效请求。'));
        await open(target);
        return registry();
      });
      scope.handle('sync:status', async () => {
        const config = await ipc.call<{ startEnabled: boolean; peers: unknown[] }>('settingGet', {
          key: 'syncSettings',
        });
        const row = options.sync()?.libraryRow(id);
        return {
          status: row ? { ...row, connected: row.phase === 'complete' } : {},
          config: { enabled: !!config?.startEnabled, peers: config?.peers ?? [] },
          librarySyncEnabled: isLibrarySyncEnabled(registry(), id),
        };
      });
      registerLibraryManager(scope, {
        stateDir,
        dataDir,
        windows,
        withTarget: locks.target,
        withSnapshot: locks.snapshot,
        activeId: id,
      });
      registerLibraryTransferIpc(scope, {
        stateDir,
        getPaths: () => ({ dataDir: dataDir(), libraryDir: paths.libraryDir, activeId: id }),
        windows,
        locks,
        services: ipc,
        notifyLocalChange: () => {},
      });
      win.once('closed', () => {
        if (!windows.allWindows().length) retire(id);
      });
    }
    let flush: (() => Promise<void>) | undefined;
    async function close() {
      await flush?.();
      ipc.closeTerminals();
      profile.protocol.unhandle('reading-asset');
      await db.close();
    }
    try {
      await db.ready;
      flush = watchArchives(paths.libraryDir, writeLog, backupLocations(entry, stateDir, dataDir(), paths.trashDir));
      profile.protocol.handle(
        'reading-asset',
        assetHandler(() => paths.libraryDir, ipc.call),
      );
      return {
        windows,
        sharedId,
        close,
        background: {
          ready: db.ready,
          get available() {
            return db.available;
          },
          request: ipc.call,
          close: async () => {},
        },
      };
    } catch (error) {
      await flush?.();
      await db.close();
      throw error;
    }
  }

  function retire(id: string) {
    const current = sessions.get(id);
    if (!current || closing.has(id)) return;
    const done = exclusive(id, async () => {
      try {
        await current.close();
      } finally {
        sessions.delete(id);
      }
    })
      .catch(error => writeLog(t('资料库进程'), error))
      .finally(() => closing.delete(id));
    closing.set(id, done);
  }

  function open(id: string) {
    return locks.snapshot(async () => {
      await closing.get(id);
      const registry = readLibraryRegistry(stateDir);
      if (id === registry.activeId) return activate(primary);
      const entry = registry.libraries.find(item => item.id === id);
      if (!entry) throw Error(t('资料库不存在。'));
      let current = sessions.get(id);
      if (!current) {
        await options.sync()?.manage({ action: 'pause', libraryId: id });
        current = await exclusive(id, async () => {
          const item = await start(entry);
          sessions.set(id, item);
          return item;
        });
      }
      try {
        await activate(current.windows);
      } catch (error) {
        retire(id);
        throw error;
      }
    });
  }
  function registerIpc() {
    const windows = primary;
    ipcMain.handle('reading:library-window', (event, id: unknown) => {
      if (
        typeof id !== 'string' ||
        (!windows.isOurWindow(event.sender) &&
          ![...sessions.values()].some(item => item.windows.isOurWindow(event.sender)))
      )
        throw Error(t('无效请求。'));
      return open(id);
    });

    registerInventory(ipcMain, windows, stateDir, dataDir);
    registerSyncStorage(ipcMain, windows, current);
    ipcMain.handle('reading:libraries-list', event => {
      if (!windows.isOurWindow(event.sender) && !windows.isSyncWindow(event.sender)) throw Error(t('无效请求。'));
      return readLibraryRegistry(stateDir);
    });

    ipcMain.handle('reading:libraries-set-sync', async (event, id: unknown, enabled: unknown) => {
      if (
        (!windows.isOurWindow(event.sender) && !windows.isSyncWindow(event.sender)) ||
        typeof id !== 'string' ||
        typeof enabled !== 'boolean'
      ) {
        throw Error(t('无效请求。'));
      }
      const result = setLibrarySyncEnabled(stateDir, id, enabled);
      await options.sync()?.refreshLibrarySyncState(id);
      return result;
    });

    ipcMain.handle('sync:browse-library', async (event, sharedId: unknown, card?: unknown) => {
      if (!primary.isSyncWindow(event.sender) || typeof sharedId !== 'string') throw Error(t('无效请求。'));
      const registry = readLibraryRegistry(stateDir);
      const entry = registry.libraries.find(row => row.sharedId === sharedId);
      if (!entry) throw Error(t('资料库不存在。'));
      if (entry.id !== registry.activeId) await open(entry.id);
      const session = sessions.get(entry.id);
      const target =
        entry.id === registry.activeId ? primary : session?.sharedId === sharedId ? session.windows : undefined;
      if (!target) throw Error(t('资料库正在切换。'));
      target.openBrowserWindow('conflict', typeof card === 'string' ? card : undefined);
    });
  }
  registerIpc();
  return {
    open,
    exclusive,
    has: (id: string) => sessions.has(id),
    async settled() {
      await Promise.all(closing.values());
      return sessions.size > 0;
    },
    owner: (sender: WebContents) =>
      Array.from(sessions.values()).find(item => item.windows.isOurWindow(sender))?.windows,
    background: (entry: LibraryEntry) => {
      const current = sessions.get(entry.id);
      return current?.sharedId === entry.sharedId ? current?.background : undefined;
    },
    async shutdown() {
      await Promise.all(closing.values());
      await Promise.all([...sessions.values()].map(item => item.close()));
    },
  };
}
