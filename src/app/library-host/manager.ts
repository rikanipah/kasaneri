/** 管理窗口只接受本窗口的请求。涉及当前工作区的操作交回原窗口保存并执行。 */
import { basename, dirname, join } from 'node:path';
import { BrowserWindow, dialog, shell, type IpcMain } from 'electron';
import { getLocale, t } from '../../core/i18n';
import type { LibraryIntent, LibraryEntry } from '../../core/model';
import {
  checkedLibraryPaths,
  prepareLibraryDirectory,
  readLibraryRegistry,
  registerLibraryAtPath,
  rootOf,
  saveEntry,
} from '../libraries';
import { libraryLabel, readDirectoryIdentity } from '../library-identity';
import { relocateLibrary } from '../library-move';
import { showOnboarding, type StartupConfiguration } from '../onboarding';
import { openLibraryV48 } from '../open-library-v48';
import type { WindowHost } from '../window-host';
export { recoverLibraryMove } from '../library-move';

interface ManagerHost {
  activeId?: string;
  stateDir: string;
  dataDir: () => string;
  windows: WindowHost;
  withTarget: <T>(id: string, run: () => Promise<T>) => Promise<T>;
  withSnapshot: <T>(run: () => Promise<T>) => Promise<T>;
}

async function initialize(host: ManagerHost, choice: StartupConfiguration) {
  const { stateDir, dataDir } = host;
  const { dataDir: root, initialOptions, displayName } = choice;
  if (!initialOptions) return registerLibraryAtPath(stateDir, dataDir(), root, undefined, true).entry;
  const { created } = prepareLibraryDirectory(stateDir, dataDir(), basename(root), dirname(root));
  const { repository } = await openLibraryV48(
    join(root, 'library'),
    join(stateDir, 'upgrade-snapshots'),
    Date.now(),
    join(root, 'trash'),
  );
  const { sync } = initialOptions;
  try {
    repository.transaction(() => {
      repository.setSetting('syncSettings', { enabled: sync, startEnabled: sync, port: 38641, peers: [] });
    });
  } finally {
    repository.close();
  }
  const registry = readLibraryRegistry(stateDir);
  if (
    readDirectoryIdentity(root) !== created.sharedId ||
    registry.libraries.some(l => l.sharedId === created.sharedId || l.name.toLowerCase() === created.name.toLowerCase())
  )
    throw Error(t('资料库名称或目录已存在。'));
  return saveEntry(stateDir, registry, { ...created, displayName, syncEnabled: sync }).entry;
}

export function registerLibraryManager(ipc: IpcMain, host: ManagerHost) {
  let current: BrowserWindow | undefined;
  const { stateDir, dataDir, windows } = host;
  ipc.handle('reading:manage-libraries', async event => {
    const owner = windows.windowOf(event.sender);
    if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    if (current) {
      current.focus();
      return null;
    }
    const win = new BrowserWindow({
      parent: owner,
      modal: true,
      title: t('管理资料库…'),
      frame: false,
      width: 900,
      height: 640,
      minWidth: 640,
      minHeight: 460,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: join(__dirname, 'onboarding-preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    current = win;
    let intent: LibraryIntent | null = null;
    let busy = false;
    const finish = (value: LibraryIntent) => {
      intent = value;
      win.close();
    };
    const closed = new Promise<LibraryIntent | null>(resolve =>
      win.once('closed', () => {
        current = undefined;
        resolve(intent);
      }),
    );
    win.on('close', event => {
      if (busy && !intent) event.preventDefault();
    });
    win.removeMenu();
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', event => event.preventDefault());
    const registry = () => readLibraryRegistry(stateDir);
    const scoped = win.webContents.ipc;
    scoped.on('manager:window', (_, action: unknown) => {
      if (action === 'minimize') win.minimize();
      if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
      if (action === 'close') win.close();
    });
    scoped.handle('manager:list', () => {
      const result = registry();
      return {
        ...result,
        activeId: host.activeId ?? result.activeId,
        libraries: result.libraries.map(e => ({ ...e, location: rootOf(dataDir(), e) })),
      };
    });
    scoped.handle('manager:action', async (_event, action: unknown, expected?: LibraryEntry, label?: unknown) => {
      if (busy || !current || win.isDestroyed()) throw Error(t('无效请求。'));
      busy = true;
      try {
        if (action === 'create') {
          const choice = await showOnboarding(join(dirname(dataDir()), 'Study-01'), stateDir, win);
          if (!choice) return;
          const entry = await host.withSnapshot(() => initialize(host, choice));
          return finish({ action: 'switch', id: entry.id });
        }
        if (action === 'open') {
          const picked = await dialog.showOpenDialog(win, {
            title: t('选择已有的 Kasaneri 资料库文件夹'),
            properties: ['openDirectory'],
          });
          if (picked.canceled || !picked.filePaths[0]) return;
          const { entry } = registerLibraryAtPath(stateDir, dataDir(), picked.filePaths[0], undefined, true);
          return finish({ action: 'openWindow', id: entry.id });
        }
        if (action === 'import' || action === 'sync') return finish({ action });
        const snapshot = registry();
        const entry = snapshot.libraries.find(l => l.id === expected?.id);
        if (!entry || entry.sharedId !== expected?.sharedId || entry.path !== expected.path)
          throw Error(t('资料库身份不一致，请检查原目录和副本。'));
        const { id, sharedId, path } = entry;
        if (action === 'switch') return finish({ action: 'openWindow', id });
        if (action === 'exportTo') return finish({ action, id });
        if (action === 'detach' || action === 'delete') return finish({ action, id, sharedId, path });
        if (action === 'rename') {
          saveEntry(stateDir, snapshot, { ...entry, displayName: libraryLabel(label) });
          return;
        }
        if (action === 'show') {
          checkedLibraryPaths(dataDir(), snapshot, id);
          const error = await shell.openPath(rootOf(dataDir(), entry));
          if (error) throw Error(error);
          return;
        }
        if (action === 'move') {
          const pick = await dialog.showOpenDialog(win, {
            title: t('选择存放新库的父文件夹'),
            properties: ['openDirectory', 'createDirectory'],
          });
          if (pick.canceled || !pick.filePaths[0]) return;
          const retained = await host.withTarget(id, () =>
            relocateLibrary(stateDir, dataDir(), entry, pick.filePaths[0]),
          );
          if (retained)
            await dialog.showMessageBox(win, { message: t('跨盘移动完成，原盘恢复副本保留在 {0}', retained) });
          return;
        }
        if (
          id === (host.activeId ?? snapshot.activeId) &&
          (action === 'export' || action === 'backup' || action === 'merge' || action === 'preview')
        )
          return finish({ action });
        throw Error(t('无效请求。'));
      } finally {
        busy = false;
      }
    });
    win.once('ready-to-show', () => win.show());
    try {
      await win.loadFile(join(__dirname, 'onboarding.html'), { query: { manager: '1', locale: getLocale() } });
      return await closed;
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  });
}
