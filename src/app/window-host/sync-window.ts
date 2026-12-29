/** 同步管理独立窗口创建：继承主窗口深浅色主题并默认最大化（无小窗闪烁）。 */
import { join } from 'node:path';
import { BrowserWindow, screen } from 'electron';
import { getLocale, t } from '../../core/i18n';
import { attachDefaultContextMenu } from './context-menu';

const THEME_PROBE = "document.documentElement.dataset.themeMode || 'dark'";

export async function createSyncManagerWindow(
  owner: BrowserWindow,
  baseDir: string,
  activate: (win: BrowserWindow) => void,
  onClosed: (win: BrowserWindow) => void,
): Promise<BrowserWindow> {
  const theme = await owner.webContents.executeJavaScript(THEME_PROBE).catch(() => 'dark');
  const display =
    owner && !owner.isDestroyed() ? screen.getDisplayMatching(owner.getBounds()) : screen.getPrimaryDisplay();
  const { workArea } = display;
  const restoredWidth = Math.min(1280, Math.max(720, workArea.width - 80));
  const restoredHeight = Math.min(840, Math.max(480, workArea.height - 80));
  let customRestored = false;
  const win = new BrowserWindow({
    x: workArea.x,
    y: workArea.y,
    width: workArea.width,
    height: workArea.height,
    minWidth: 720,
    minHeight: 480,
    icon: join(baseDir, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
    backgroundColor: theme === 'light' ? '#f6f5f9' : '#1c1c1c',
    frame: false,
    show: false,
    paintWhenInitiallyHidden: true,
    autoHideMenuBar: true,
    title: t('同步管理'),
    webPreferences: { preload: join(baseDir, 'sync-preload.cjs'), sandbox: true, contextIsolation: true },
  });
  win.webContents.ipc.on('sync:window', (_, action: unknown) => {
    if (action === 'minimize') win.minimize();
    if (action === 'maximize') {
      if (win.isMaximized()) {
        win.unmaximize();
        if (!customRestored) {
          customRestored = true;
          win.setBounds({
            x: Math.round(workArea.x + (workArea.width - restoredWidth) / 2),
            y: Math.round(workArea.y + (workArea.height - restoredHeight) / 2),
            width: restoredWidth,
            height: restoredHeight,
          });
        }
      } else {
        win.maximize();
      }
    }
    if (action === 'close') win.close();
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', event => event.preventDefault());
  attachDefaultContextMenu(win.webContents);
  win.once('closed', () => onClosed(win));
  try {
    const ready = new Promise<void>(resolve => {
      win.once('ready-to-show', () => resolve());
      win.once('closed', () => resolve());
    });
    await win.loadFile(join(baseDir, 'sync.html'), { query: { locale: getLocale(), theme } });
    await ready;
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
