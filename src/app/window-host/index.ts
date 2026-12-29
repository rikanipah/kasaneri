/** 桌面窗口宿主：管理工作区、子窗口、三区窗口及窗口控制 IPC。 */

import { join } from 'node:path';
import { BrowserWindow, dialog, type IpcMain, type WebContents } from 'electron';
import { getLocale, t } from '../../core/i18n';
import type { ZoneActivation } from '../../core/model';
import type { UnknownObject } from '../../data/contracts';
import { attachDefaultContextMenu, bindWorkspaceWebContents, registerEditActionIpc } from './context-menu';
import { createSwitchBarrier } from './switch-barrier';
import { syncWindowHost } from './sync-window';

export { attachDefaultContextMenu };

interface WorkspaceOptions {
  partition: string;
  bind: (win: BrowserWindow) => void;
  openSync: (owner: BrowserWindow) => Promise<void>;
}
export interface WindowHost {
  openBrowserWindow: (status?: 'conflict', cardId?: string) => void;
  openSync: (owner: BrowserWindow) => Promise<void>;
  windowOf: (sender: WebContents) => BrowserWindow | null;
  mainWindows: () => BrowserWindow[];
  liveWindow: () => BrowserWindow | undefined;
  isOurWindow: (sender: WebContents) => boolean;
  isSyncWindow: (sender: WebContents) => boolean;
  sendSyncWindow: (channel: string, ...args: unknown[]) => void;
  isWorkspaceWindow: (win: BrowserWindow) => boolean;
  allWindows: () => BrowserWindow[];
  getMainWindow: () => BrowserWindow | undefined;
  pickDirectory: (title: string, createDirectory?: boolean) => Promise<string | undefined>;
  broadcastMain: (channel: string, ...args: unknown[]) => void;
  broadcastOthers: (sender: WebContents, channel: string, ...args: unknown[]) => void;
  openChildWindow: (
    key: string,
    query: { [key: string]: string },
    size: { width: number; height: number; minWidth: number; minHeight: number },
  ) => BrowserWindow | undefined;
  openCardWindow: (id: string) => void;
  createWorkspaceWindow: (load?: boolean) => BrowserWindow;
  loadWorkspace: (win: BrowserWindow, query?: { [key: string]: string }) => Promise<void>;
  setMainWindow: (win: BrowserWindow) => void;
  prepareLibrarySwitch: () => Promise<(committed: boolean) => void>;
  prepareSnapshotRestore: (
    owner: BrowserWindow,
    purpose?: 'backup',
  ) => Promise<{ assertValid: () => void; cancel: () => void }>;
  registerIpc: (ipcMain: IpcMain) => void;
}

function asObj(value: unknown): UnknownObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as UnknownObject) : {};
}

function optionalZoneTarget(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw Error(t('无效请求。'));
  return value;
}

export function createWindowHost(baseDir: string, options?: WorkspaceOptions): WindowHost {
  const cardWindows = new Set<BrowserWindow>();
  const workspaceWindows = new Set<BrowserWindow>();
  const workspaceLoads = new WeakMap<BrowserWindow, Promise<void>>();
  const approvedWindowClosures = new WeakSet<BrowserWindow>();
  const hideOnClose = new WeakSet<BrowserWindow>();
  const pendingCloseRequests = new WeakSet<BrowserWindow>();
  const childWindows = new Map<string, BrowserWindow>();
  const childWindowQueries = new Map<string, string>();
  let mainWin: BrowserWindow | undefined;
  let reviewWindow: BrowserWindow | null = null;
  let systemWindow: BrowserWindow | null = null;
  const sync = syncWindowHost(baseDir, activateWorkspace);
  const { openSync } = sync;
  const isSyncWindow = (sender: WebContents) => sync.window()?.webContents === sender;
  const sendSyncWindow = (channel: string, ...args: unknown[]) => {
    const win = sync.window();
    if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
  };
  const switching = createSwitchBarrier(allWindows, () => mainWin, closeExtraWindowsForSwitch);

  function windowOf(sender: WebContents): BrowserWindow | null {
    if (switching.sealed()) return null;
    const owner = BrowserWindow.fromWebContents(sender);
    if (!owner || owner.isDestroyed()) return null;
    return workspaceWindows.has(owner) || cardWindows.has(owner) ? owner : null;
  }

  function mainWindows(): BrowserWindow[] {
    return [...workspaceWindows].filter(candidate => !candidate.isDestroyed());
  }

  function liveWindow(): BrowserWindow | undefined {
    const focused = BrowserWindow.getFocusedWindow();
    if (focused && !focused.isDestroyed() && (workspaceWindows.has(focused) || cardWindows.has(focused)))
      return focused;
    const all = mainWindows();
    return (mainWin && !mainWin.isDestroyed() ? mainWin : undefined) ?? all[0];
  }

  const isOurWindow = (sender: WebContents) => Boolean(windowOf(sender));
  const isWorkspaceWindow = (win: BrowserWindow) => workspaceWindows.has(win);
  function allWindows() {
    return [...workspaceWindows, ...cardWindows];
  }

  async function pickDirectory(title: string, createDirectory = false): Promise<string | undefined> {
    const parent = liveWindow();
    const options = {
      title,
      properties: (createDirectory ? ['openDirectory', 'createDirectory'] : ['openDirectory']) as (
        | 'openDirectory'
        | 'createDirectory'
      )[],
    };
    const picked = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
    return picked.canceled ? undefined : picked.filePaths[0];
  }

  function broadcastMain(channel: string, ...args: unknown[]): void {
    const targets = [...mainWindows(), ...cardWindows];
    const syncWindow = sync.window();
    if (channel === 'reading:theme' && syncWindow) targets.push(syncWindow);
    for (const target of targets) if (!target.isDestroyed()) target.webContents.send(channel, ...args);
  }

  function broadcastOthers(sender: WebContents, channel: string, ...args: unknown[]): void {
    for (const target of [...mainWindows(), ...cardWindows]) {
      if (!target.isDestroyed() && target.webContents !== sender) target.webContents.send(channel, ...args);
    }
  }

  function openChildWindow(
    key: string,
    query: { [key: string]: string },
    size: { width: number; height: number; minWidth: number; minHeight: number },
  ) {
    if (switching.busy()) throw Error(t('资料库正在切换。'));
    for (const child of cardWindows) {
      if (child.isDestroyed()) cardWindows.delete(child);
    }
    const existing = childWindows.get(key);
    const signature = JSON.stringify(query);
    if (existing && !existing.isDestroyed()) {
      existing.show();
      existing.focus();
      if (childWindowQueries.get(key) !== signature) {
        childWindowQueries.set(key, signature);
        void existing.loadFile(join(baseDir, 'index.html'), { query: { ...query, locale: getLocale() } });
      }
      return;
    }
    const child = new BrowserWindow({
      ...size,
      frame: false,
      icon: join(baseDir, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      backgroundColor: '#1e1e1e',
      show: false,
      webPreferences: {
        partition: options?.partition,
        preload: join(baseDir, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        autoplayPolicy: 'no-user-gesture-required',
      },
    });
    child.removeMenu();
    child.setTitle(key);
    bindWorkspaceWebContents(child.webContents);
    child.once('ready-to-show', () => {
      if (child.isDestroyed()) return;
      if (key === 'IR-stats') child.maximize();
      child.show();
    });
    child.on('close', event => {
      if (approvedWindowClosures.has(child) || child.webContents.isCrashed()) return;
      event.preventDefault();
      if (!switching.busy()) child.webContents.send('reading:close-requested');
    });
    child.on('closed', () => {
      cardWindows.delete(child);
      if (childWindows.get(key) === child) childWindows.delete(key);
      childWindowQueries.delete(key);
    });
    cardWindows.add(child);
    childWindows.set(key, child);
    options?.bind(child);
    childWindowQueries.set(key, signature);
    void child.loadFile(join(baseDir, 'index.html'), { query: { ...query, locale: getLocale() } });
    return child;
  }

  const openCardWindow = (id: string) => {
    openChildWindow('IR-card-' + id, { card: id }, { width: 920, height: 760, minWidth: 520, minHeight: 420 });
  };

  function openBrowserWindow(status?: 'conflict', cardId?: string | null, zone?: 'main' | 'review' | 'system') {
    const child = openChildWindow(
      'IR-browser-' + (zone ?? 'main'),
      {
        browser: '1',
        ...(status ? { status } : {}),
        ...(cardId ? { select: cardId } : {}),
        ...(zone && zone !== 'main' ? { zone } : {}),
      },
      { width: 1280, height: 840, minWidth: 880, minHeight: 520 },
    );
    if (child && !child.isDestroyed()) child.maximize();
  }

  function loadWorkspace(win: BrowserWindow, query: { [key: string]: string } = {}): Promise<void> {
    const ready = win.loadFile(join(baseDir, 'index.html'), { query: { ...query, locale: getLocale() } });
    workspaceLoads.set(win, ready);
    return ready;
  }

  function activateWorkspace(win: BrowserWindow): void {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }

  function createWorkspaceWindow(load = true): BrowserWindow {
    if (switching.busy()) throw Error(t('资料库正在切换。'));
    const win = new BrowserWindow({
      width: 1440,
      height: 920,
      minWidth: 760,
      minHeight: 500,
      frame: false,
      icon: join(baseDir, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
      backgroundColor: '#1e1e1e',
      show: false,
      webPreferences: {
        partition: options?.partition,
        preload: join(baseDir, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    win.removeMenu();
    bindWorkspaceWebContents(win.webContents);
    win.on('close', event => {
      if (approvedWindowClosures.has(win)) return;
      event.preventDefault();
      if (switching.busy()) return;
      if (
        (win === reviewWindow || win === systemWindow) &&
        mainWindows().some(other => other !== reviewWindow && other !== systemWindow)
      ) {
        hideOnClose.add(win);
      }
      pendingCloseRequests.add(win);
      win.webContents.send('reading:close-requested');
    });
    win.on('closed', () => {
      workspaceWindows.delete(win);
      if (!mainWindows().length) sync.window()?.close();
      if (win === mainWin) {
        const survivor = mainWindows()[0];
        if (survivor) mainWin = survivor;
      }
      if (
        win !== reviewWindow &&
        win !== systemWindow &&
        !mainWindows().some(other => other !== reviewWindow && other !== systemWindow)
      ) {
        for (const zoneWin of [reviewWindow, systemWindow]) {
          if (zoneWin && !zoneWin.isDestroyed() && !zoneWin.isVisible()) {
            approvedWindowClosures.add(zoneWin);
            zoneWin.close();
          }
        }
      }
    });
    workspaceWindows.add(win);
    options?.bind(win);
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) {
        win.maximize();
        win.show();
      }
    });
    if (load)
      void loadWorkspace(win).catch(() => {
        if (!win.isDestroyed()) win.destroy();
      });
    return win;
  }

  async function showZone(mode: 'review' | 'system', target: ZoneActivation): Promise<boolean> {
    if (switching.busy()) return false;
    let win = mode === 'review' ? reviewWindow : systemWindow;
    if (!win || win.isDestroyed()) {
      const created = createWorkspaceWindow(false);
      if (mode === 'review') reviewWindow = created;
      else systemWindow = created;
      created.once('closed', () => {
        if (reviewWindow === created) reviewWindow = null;
        if (systemWindow === created) systemWindow = null;
      });
      const ready = loadWorkspace(created, { [mode]: '1' });
      void ready.catch(() => {
        if (!created.isDestroyed()) created.destroy();
      });
      win = created;
    }
    await workspaceLoads.get(win);
    if (switching.busy() || win.isDestroyed()) return false;
    hideOnClose.delete(win);
    pendingCloseRequests.delete(win);
    activateWorkspace(win);
    win.webContents.send('reading:zone-activate', target);
    return true;
  }

  function closeExtraWindowsForSwitch(): void {
    sync.window()?.close();
    for (const win of allWindows()) {
      if (win !== mainWin && !win.isDestroyed()) {
        approvedWindowClosures.add(win);
        win.close();
      }
    }
  }

  function registerIpc(ipcMain: IpcMain): void {
    switching.bind(ipcMain);
    registerEditActionIpc(ipcMain, isOurWindow);
    ipcMain.on('reading:window', (event, action) => {
      if (switching.busy()) return;
      const target = windowOf(event.sender);
      if (!target) return;
      if (action === 'new') {
        createWorkspaceWindow();
        return;
      }
      if (action === 'minimize' && process.platform !== 'linux') target.minimize();
      if (action === 'maximize') target.isMaximized() ? target.unmaximize() : target.maximize();
      if (action === 'close') target.close();
    });
    ipcMain.handle('reading:sync-window', async event => {
      if (switching.busy()) throw Error(t('资料库正在切换。'));
      const owner = windowOf(event.sender);
      if (!owner || !isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
      return (options?.openSync ?? openSync)(owner);
    });
    ipcMain.handle('reading:sync-action', (event, action: unknown, card?: unknown) => {
      if (switching.busy()) throw Error(t('资料库正在切换。'));
      if (!isSyncWindow(event.sender)) throw Error(t('无效请求。'));
      if (action === 'conflicts') {
        openBrowserWindow('conflict', typeof card === 'string' ? card : undefined);
        return;
      }
      const owner = sync.owner() ?? mainWindows()[0];
      if (!owner || action !== 'libraries') throw Error(t('无效请求。'));
      activateWorkspace(owner);
      owner.webContents.send('reading:sync-settings', action);
    });
    ipcMain.handle('reading:review-window', (event, target: unknown) => {
      if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
      const value = optionalZoneTarget(target);
      return showZone(
        'review',
        value ? (value.startsWith('review-deck:') ? { deckId: value } : { cardId: value }) : {},
      );
    });
    ipcMain.handle('reading:system-window', (event, target: unknown) => {
      if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
      const value = optionalZoneTarget(target);
      return showZone(
        'system',
        value ? (value.startsWith('system-folder:') ? { folderId: value } : { cardId: value }) : {},
      );
    });
    ipcMain.handle('reading:focus-todo-card', async (event, cardId: unknown) => {
      if (switching.busy()) return false;
      if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
      const targetId = optionalZoneTarget(cardId);
      let todo = mainWindows().find(win => win !== reviewWindow && win !== systemWindow);
      if (!todo) {
        todo = createWorkspaceWindow(false);
        mainWin = todo;
        const ready = loadWorkspace(todo);
        const created = todo;
        void ready.catch(() => {
          if (!created.isDestroyed()) created.destroy();
        });
      }
      await workspaceLoads.get(todo);
      if (switching.busy() || todo.isDestroyed()) return false;
      activateWorkspace(todo);
      if (targetId) todo.webContents.send('reading:focus-todo-card', targetId);
      return true;
    });
    ipcMain.handle('reading:card-window', (event, payload: unknown) => {
      if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
      const id = String(asObj(payload).id || '');
      if (!id) throw Error(t('卡片编号无效。'));
      openCardWindow(id);
      return true;
    });
    ipcMain.handle('reading:browser-window', (event, payload: unknown) => {
      if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
      const raw = asObj(payload);
      const zone = raw.zone === 'review' || raw.zone === 'system' ? raw.zone : 'main';
      openBrowserWindow(
        raw.status === 'conflict' ? 'conflict' : undefined,
        typeof raw.cardId === 'string' ? raw.cardId || null : null,
        zone,
      );
      return true;
    });
    ipcMain.handle('reading:add-card-window', (event, payload: unknown) => {
      if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
      const raw = asObj(payload);
      const reviewDeckId = String(raw.reviewDeckId || raw.folderId || '') || null;
      openChildWindow(
        'IR-add',
        { add: '1', ...(reviewDeckId ? { reviewDeckId } : {}) },
        { width: 760, height: 640, minWidth: 560, minHeight: 460 },
      );
      return true;
    });
    ipcMain.handle('reading:statistics-window', (event, payload: unknown) => {
      if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
      const raw = asObj(payload);
      const folderId = typeof raw.folderId === 'string' && raw.folderId ? raw.folderId : null;
      const tab = raw.tab === 'reading' ? 'reading' : 'review';
      openChildWindow(
        'IR-stats',
        { stats: '1', tab, ...(folderId ? { folderId } : {}) },
        { width: 1080, height: 840, minWidth: 680, minHeight: 500 },
      );
      return true;
    });
    ipcMain.handle('reading:graph-window', (event, payload: unknown) => {
      if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
      const raw = asObj(payload);
      const scope = raw.scope === 'local' ? 'local' : 'global';
      const centerId = typeof raw.centerId === 'string' && raw.centerId ? raw.centerId : null;
      const folderId = typeof raw.folderId === 'string' && raw.folderId ? raw.folderId : null;
      openChildWindow(
        'IR-graph',
        { graph: '1', scope, ...(centerId ? { centerId } : {}), ...(folderId ? { folderId } : {}) },
        { width: 1180, height: 820, minWidth: 680, minHeight: 480 },
      );
      return true;
    });
    ipcMain.on('reading:card-window-close', event => {
      const target = windowOf(event.sender);
      if (target && cardWindows.has(target)) target.close();
    });
    ipcMain.on('reading:close-ready', event => {
      if (switching.busy()) return;
      const target = windowOf(event.sender);
      if (!target) return;
      if ((target === reviewWindow || target === systemWindow) && !pendingCloseRequests.has(target)) return;
      pendingCloseRequests.delete(target);
      if (hideOnClose.delete(target)) {
        target.hide();
        return;
      }
      approvedWindowClosures.add(target);
      target.close();
    });
  }

  return {
    openSync,
    openBrowserWindow,
    windowOf,
    mainWindows,
    liveWindow,
    isOurWindow,
    isSyncWindow,
    sendSyncWindow,
    isWorkspaceWindow,
    allWindows,
    getMainWindow: () => mainWin,
    setMainWindow: win => {
      mainWin = win;
    },
    pickDirectory,
    broadcastMain,
    broadcastOthers,
    openChildWindow,
    openCardWindow,
    createWorkspaceWindow,
    loadWorkspace,
    prepareLibrarySwitch: switching.prepare,
    prepareSnapshotRestore: switching.prepareRestore,
    registerIpc,
  };
}
