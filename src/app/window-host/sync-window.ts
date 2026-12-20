/** 同步管理独立窗口创建：继承主窗口深浅色主题并默认最大化。 */
import { join } from 'node:path';
import { BrowserWindow, nativeTheme } from 'electron';
import { getLocale, t } from '../../core/i18n';

const THEME_PROBE =
  "document.documentElement.classList.contains('theme-light') || document.documentElement.dataset.theme === 'light' ? 'light' : 'dark'";

export async function createSyncManagerWindow(
  owner: BrowserWindow,
  baseDir: string,
  activate: (win: BrowserWindow) => void,
  onClosed: (win: BrowserWindow) => void,
): Promise<BrowserWindow> {
  const theme =
    (await owner.webContents.executeJavaScript(THEME_PROBE).catch(() => 'dark')) === 'light' ? 'light' : 'dark';
  nativeTheme.themeSource = theme;
  const win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 720,
    minHeight: 480,
    backgroundColor: theme === 'light' ? '#f6f5f9' : '#1c1c1c',
    frame: false,
    show: false,
    autoHideMenuBar: true,
    title: t('同步管理'),
    webPreferences: { preload: join(baseDir, 'sync-preload.cjs'), sandbox: true, contextIsolation: true },
  });
  win.webContents.ipc.on('sync:window', (_, action: unknown) => {
    if (action === 'minimize') win.minimize();
    if (action === 'maximize') win.isMaximized() ? win.unmaximize() : win.maximize();
    if (action === 'close') win.close();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.once('closed', () => onClosed(win));
  try {
    await win.loadFile(join(baseDir, 'sync.html'), { query: { locale: getLocale(), theme } });
    if (!win.isDestroyed()) {
      win.maximize();
      activate(win);
    }
    return win;
  } catch (error) {
    if (!win.isDestroyed()) win.destroy();
    throw error;
  }
}

/** 各资料库共用一个同步窗口，管理资料库命令返回最后发起操作的工作区。 */
export function syncWindowHost(baseDir: string, activateWorkspace: (win: BrowserWindow) => void) {
  let syncWindow: BrowserWindow | undefined;
  let syncOpening: Promise<BrowserWindow> | undefined;
  let syncOwner: BrowserWindow | undefined;

  async function openSync(owner: BrowserWindow) {
    syncOwner = owner;
    if (syncWindow && !syncWindow.isDestroyed()) {
      activateWorkspace(syncWindow);
      return;
    }
    if (syncOpening) {
      await syncOpening.catch(() => {});
      if (syncWindow && !syncWindow.isDestroyed()) activateWorkspace(syncWindow);
      return;
    }
    syncOpening = createSyncManagerWindow(owner, baseDir, activateWorkspace, closed => {
      if (syncWindow === closed) {
        syncWindow = undefined;
        syncOwner = undefined;
      }
    });
    try {
      syncWindow = await syncOpening;
    } finally {
      syncOpening = undefined;
    }
  }

  return {
    openSync,
    window: () => syncWindow,
    owner: () => (syncOwner && !syncOwner.isDestroyed() ? syncOwner : undefined),
  };
}
