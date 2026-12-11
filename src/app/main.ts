/** 装配桌面窗口、资料库、同步、备份及受限 IPC 接口。 */
import type { ZoneActivation } from '../core/model';
import { parseBuildIdentity } from '../core/build-identity';
import { app, BrowserWindow, dialog, ipcMain, protocol, shell, type WebContents } from 'electron';
import { Worker } from 'node:worker_threads';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { EditorSlot } from '../core/model';
import { assetHandler } from './assets';
import { createBackupService, defaultBackupConfig } from './backup';
import { DatabaseClient } from './database-client';
import { installApplicationLogging } from './logging';
import { defaultDataDirectory, migrateLibraryFolder, migrateStateFiles } from './paths';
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
} from './libraries';
import { exportLibraryPackage, extractLibraryPackage, importLibraryAsNew } from './library-package';
import { registerTerminalHost } from './terminal-host';
import { writeSnapshot } from './snapshot';
import { createSyncService } from '../sync/runtime';
import { existingLibrary, readStartupConfiguration, saveStartupConfiguration, showOnboarding } from './onboarding';
import { LocalUiState } from './local-state';
import { DEFAULT_LOCALE, getLocale, parseLocale, setLocale, t } from '../core/i18n';
import { ACTION_NAMES } from '../core/action-contracts';
import type { TrashActions } from '../data/contracts';
import { registerMainRequests, registerSnapshotIpc } from './main-requests';

app.commandLine.appendSwitch('disable-features', 'OverlayScrollbar');

if (process.platform === 'linux') {
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  app.commandLine.appendSwitch('enable-wayland-ime');
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'reading-asset',
    privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true },
  },
]);

const appDirectory = realpathSync(app.isPackaged ? dirname(app.getPath('exe')) : resolve(__dirname, '..'));
const defaultDataDir = defaultDataDirectory(appDirectory);
const configuredDataDir = process.env.READING_DATA_DIR;
const dataDirectoryOverride =
  configuredDataDir && existsSync(configuredDataDir) ? realpathSync(configuredDataDir) : configuredDataDir;
let dataDir = dataDirectoryOverride || defaultDataDir;

let libraryDir = join(dataDir, 'library');
let trashDir = join(dataDir, 'trash');

const stateDir = join(dirname(dataDir), 'state');
const startupFile = join(stateDir, 'startup.json');

const uiState = new LocalUiState(stateDir);
function installerLocale() {
  try {
    return parseLocale(readFileSync(join(appDirectory, 'install-language.txt'), 'utf8').trim());
  } catch {
    return undefined;
  }
}
setLocale(parseLocale(uiState.get('language')) ?? installerLocale() ?? DEFAULT_LOCALE);
app.commandLine.appendSwitch('lang', getLocale());
const writeLog = installApplicationLogging(stateDir);
migrateStateFiles(dataDir, stateDir);
app.setPath('userData', join(stateDir, 'window-profile'));
app.setName('Kasaneri');

const cardWindows = new Set<BrowserWindow>();
const approvedCardClosures = new WeakSet<BrowserWindow>();

const workspaceWindows = new Set<BrowserWindow>();
const workspaceLoads = new WeakMap<BrowserWindow, Promise<void>>();
let reviewWindow: BrowserWindow | null = null,
  systemWindow: BrowserWindow | null = null;
const approvedWindowClosures = new WeakSet<BrowserWindow>();
const hideOnClose = new WeakSet<BrowserWindow>();

const pendingCloseRequests = new WeakSet<BrowserWindow>();
const editorCards = new Map<number, Map<EditorSlot, Set<string>>>();
let waitingForEditors: string[] = [];
let contentRetry: ReturnType<typeof setTimeout> | undefined;
let lastContentReport = 0;
function windowOf(sender: WebContents): BrowserWindow | null {
  if (window && !window.isDestroyed() && sender === window.webContents) return window;
  for (const child of workspaceWindows) if (!child.isDestroyed() && sender === child.webContents) return child;
  for (const child of cardWindows) if (!child.isDestroyed() && sender === child.webContents) return child;
  return null;
}

function mainWindows(): BrowserWindow[] {
  return [...workspaceWindows].filter(candidate => !candidate.isDestroyed());
}

function liveWindow(): BrowserWindow | undefined {
  if (window && !window.isDestroyed()) return window;
  return mainWindows()[0];
}
async function pickDirectory(title: string, createDirectory = false): Promise<string | undefined> {
  const parent = liveWindow(),
    options = {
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
  for (const target of [...mainWindows(), ...cardWindows])
    if (!target.isDestroyed()) target.webContents.send(channel, ...args);
}
function broadcastOthers(sender: WebContents, channel: string, ...args: unknown[]): void {
  for (const target of [...mainWindows(), ...cardWindows]) {
    if (!target.isDestroyed() && target.webContents !== sender) target.webContents.send(channel, ...args);
  }
}
const zoneViewActions = new Set([
  'zoneCreateContainer',
  'zoneRenameContainer',
  'zoneMoveContainer',
  'zoneRemoveContainer',
  'zoneRestoreContainer',
  'zoneMoveCards',
]);
const studyViewActions = new Set([
  'reviewGrade',
  'reviewUndo',
  'recordForgotten',
  'resetMemory',
  'clearMemoryHistory',
  'reviewAgainDependents',
  'pauseCard',
  'undoPauseCard',
  'setStudyEnabled',
  'setStudyEnabledBatch',
  'restoreStudyEnabledBatch',
  'enrollReadingCard',
  'undoReadingEnrollment',
  'setPushEnabled',
  'readingUnqueue',
  'buryCard',
  'undoBuryCard',
  'setCardHold',
  'setPriority',
  'setPrerequisite',
  'addMemoryPrerequisites',
  'addHighlightMemoryRelation',
  'configSave',
  'deckConfigSave',
  'optimizeDeckApply',
  'addCardTag',
  'removeCardTag',
]);
const relationViewActions = new Set([
  'setAnchor',
  'setDirectedHighlight',
  'removeHighlight',
  'addRelatedCard',
  'addMemoryChild',
  'addMemoryPrerequisites',
  'addHighlightMemoryRelation',
  'moveMemoryChild',
  'dropMemoryChild',
  'dropMemoryParent',
  'relateMemoryCards',
  'restoreMemoryEdges',
  'removeCurrentCardRelations',
  'restoreCardRelations',
  'removeAllCardRelations',
  'removeCardRelation',
]);
const isOurWindow = (sender: WebContents) => Boolean(windowOf(sender));
let database: DatabaseClient | undefined;
let contentRequestId = 0,
  window: BrowserWindow,
  shuttingDown = false;
let librarySwitching = false;
function activeDatabase(): DatabaseClient {
  if (librarySwitching) throw Error(t('资料库正在切换。'));
  if (!database?.available) throw Error(t('资料库暂不可用。'));
  return database;
}
const waitForDatabase = async () => activeDatabase().ready;

async function call<T = any>(action: string, payload?: unknown): Promise<T> {
  const client = activeDatabase();
  if (action !== 'syncContentApply') {
    const result = await client.request<T>(action, payload);
    if (
      [
        'syncApplyOps',
        'syncReplayPending',
        'syncApplyDecisions',
        'syncSettingsReceive',
        'syncSettingsResolve',
        'syncResolveConflict',
      ].includes(action)
    ) {
      const update = result as { applied?: number | unknown[]; conflicts?: unknown[] };
      const hasApplied = Array.isArray(update?.applied) ? update.applied.length > 0 : Boolean(update?.applied);
      const settings = action === 'syncSettingsReceive' || action === 'syncSettingsResolve';
      if (update?.conflicts?.length) broadcastMain('reading:synced-content', false);
      if (hasApplied || action === 'syncSettingsResolve' || action === 'syncResolveConflict')
        broadcastMain('reading:study-changed', settings, false, hasApplied);
    }
    if (action === 'syncResolveStructure' && (result as { status?: string } | null)?.status === 'applied') {
      const outcome = result as { removal?: { parentId: string | null; destinationId: string | null } };
      if (outcome.removal)
        broadcastMain('reading:node-removed', outcome.removal.parentId, outcome.removal.destinationId);
      else broadcastMain('reading:synced-content', true);
      broadcastMain('reading:study-changed', false);
    }
    if (
      (action === 'syncChooseContent' || action === 'syncDiscardContent') &&
      (result as { status?: string } | null)?.status === 'applied'
    ) {
      broadcastMain('reading:synced-content', true);
      broadcastMain('reading:study-changed', false);
    }
    return result;
  }
  const id = ++contentRequestId;
  const result = await client.request<{ applied: number; conflicts: number; editingIds?: string[] }>(action, {
    protectedIds: [...protectedCards()],
  });
  if (id > lastContentReport) {
    lastContentReport = id;
    waitingForEditors = result.editingIds ?? [];
    retryAfterEditing();
  }
  if (result.applied || result.conflicts) broadcastMain('reading:synced-content', result.applied > 0);
  return result as T;
}

function protectedCards(except?: number): Set<string> {
  const ids = new Set<string>();
  for (const [sender, slots] of editorCards) {
    if (sender === except) continue;
    for (const cards of slots.values()) for (const id of cards) ids.add(id);
  }
  return ids;
}

function retryAfterEditing(): void {
  if (shuttingDown || contentRetry || !waitingForEditors.length) return;
  const protectedIds = protectedCards();
  if (waitingForEditors.every(id => protectedIds.has(id))) return;
  contentRetry = setTimeout(() => {
    contentRetry = undefined;
    if (!shuttingDown) void call('syncContentApply').catch(error => writeLog(t('同步写回重试'), error));
  }, 0);
}

function editorSlot(value: unknown): value is EditorSlot {
  return value === 'workspace' || value === 'browser';
}

ipcMain.handle('reading:editor-card', async (event, slot: unknown, id: unknown, light: unknown) => {
  if (!isOurWindow(event.sender) || !editorSlot(slot) || typeof id !== 'string' || !id)
    throw Error(t('无效的卡片请求。'));
  await waitForDatabase();
  if (event.sender.isDestroyed()) return null;
  const sender = event.sender.id;
  let slots = editorCards.get(sender);
  if (!slots) {
    slots = new Map();
    editorCards.set(sender, slots);
    const release = () => {
      editorCards.delete(sender);
      retryAfterEditing();
    };
    event.sender.once('destroyed', release);
    event.sender.once('render-process-gone', release);
  }
  const cards = slots.get(slot) ?? new Set<string>();
  cards.add(id);
  slots.set(slot, cards);
  return call('openCard', { id, light: light === true });
});
ipcMain.on('reading:editor-active', (event, slot: unknown, id: unknown) => {
  if (!isOurWindow(event.sender) || !editorSlot(slot) || (id !== null && typeof id !== 'string')) return;
  const slots = editorCards.get(event.sender.id);
  if (!slots) return;
  if (typeof id === 'string' && slots.get(slot)?.has(id)) slots.set(slot, new Set([id]));
  else slots.delete(slot);
  retryAfterEditing();
});

async function bootDatabase(): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  await mkdir(libraryDir, { recursive: true });
  const worker = new Worker(join(__dirname, 'worker.cjs'), {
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
    if (!shuttingDown) broadcastMain('reading:storage-error', error.message);
  });
  database = client;
  try {
    await client.ready;
  } catch (error) {
    await closeDatabase().catch(() => {});
    throw error;
  }
}

async function closeDatabase(): Promise<void> {
  const client = database;
  database = undefined;
  await client?.close();
}

const allowed = new Set<string>(ACTION_NAMES);

let notifyLocalChange: (action: string) => void = () => {};

ipcMain.handle('reading:ui-state-get', (event, key: unknown) => {
  if (!isOurWindow(event.sender) || typeof key !== 'string' || !key || key.length > 64)
    throw Error(t('无效的本机状态请求。'));
  return uiState.get(key);
});
ipcMain.handle('reading:ui-state-set', (event, key: unknown, value: unknown) => {
  if (!isOurWindow(event.sender) || typeof key !== 'string' || !key || key.length > 64)
    throw Error(t('无效的本机状态请求。'));
  uiState.set(key, value);
});
ipcMain.handle('reading:language-get', event => {
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  return parseLocale(uiState.get('language')) ?? getLocale();
});
ipcMain.handle('reading:language-set', (event, value: unknown) => {
  const language = parseLocale(value);
  if (!isOurWindow(event.sender) || !language) throw Error(t('无效请求。'));
  uiState.set('language', language);
});
registerMainRequests({
  dataDir: () => dataDir,
  libraryDir: () => libraryDir,
  allowed,
  studyViewActions,
  relationViewActions,
  zoneViewActions,
  isOurWindow,
  windowOf,
  isWorkspaceWindow: win => workspaceWindows.has(win),
  allWindows: () => [...workspaceWindows, ...cardWindows],
  pickDirectory,
  call,
  waitForDatabase,
  notifyLocalChange,
  broadcastMain,
  broadcastOthers,
  openCardWindow,
  openPickerWindow: key =>
    openChildWindow(key, { browser: '1', picker: '1' }, { width: 1280, height: 840, minWidth: 880, minHeight: 520 }),
});
ipcMain.on('reading:window', (event, action) => {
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

const childWindowQueries = new Map<string, string>();
function openChildWindow(
  key: string,
  query: Record<string, string>,
  size: { width: number; height: number; minWidth: number; minHeight: number },
) {
  for (const child of cardWindows) {
    if (child.isDestroyed()) {
      cardWindows.delete(child);
      continue;
    }
  }
  const existing = [...cardWindows].find(child => child.getTitle() === key);
  const signature = JSON.stringify(query);
  if (existing && !existing.isDestroyed()) {
    existing.show();
    existing.focus();
    if (childWindowQueries.get(key) !== signature) {
      childWindowQueries.set(key, signature);
      void existing.loadFile(join(__dirname, 'index.html'), { query: { ...query, locale: getLocale() } });
    }
    return;
  }

  const child = new BrowserWindow({
    ...size,
    frame: false,
    backgroundColor: '#1e1e1e',
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,

      autoplayPolicy: 'no-user-gesture-required',
    },
  });
  child.removeMenu();
  child.setTitle(key);
  child.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  child.webContents.on('will-navigate', event => event.preventDefault());
  child.once('ready-to-show', () => {
    if (!child.isDestroyed()) child.show();
  });
  child.on('close', event => {
    if (approvedCardClosures.has(child) || child.webContents.isCrashed()) return;
    event.preventDefault();
    child.webContents.send('reading:close-requested');
  });
  child.on('closed', () => {
    cardWindows.delete(child);
    childWindowQueries.delete(key);
  });
  cardWindows.add(child);
  childWindowQueries.set(key, signature);
  void child.loadFile(join(__dirname, 'index.html'), { query: { ...query, locale: getLocale() } });
  return child;
}
function openCardWindow(id: string) {
  openChildWindow('IR-card-' + id, { card: id }, { width: 920, height: 760, minWidth: 520, minHeight: 420 });
}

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
function openAddCardWindow(reviewDeckId: string | null) {
  openChildWindow(
    'IR-add',
    { add: '1', ...(reviewDeckId ? { reviewDeckId } : {}) },
    { width: 760, height: 640, minWidth: 560, minHeight: 460 },
  );
}
function openStatisticsWindow(folderId: string | null, tab: 'review' | 'reading') {
  openChildWindow(
    'IR-stats',
    { stats: '1', tab, ...(folderId ? { folderId } : {}) },
    { width: 1080, height: 840, minWidth: 680, minHeight: 500 },
  );
}
function openGraphWindow(scope: 'global' | 'local', centerId: string | null, folderId: string | null) {
  openChildWindow(
    'IR-graph',
    { graph: '1', scope, ...(centerId ? { centerId } : {}), ...(folderId ? { folderId } : {}) },
    { width: 1180, height: 820, minWidth: 680, minHeight: 480 },
  );
}

function createWorkspaceWindow(load = true): BrowserWindow {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 760,
    minHeight: 500,
    frame: false,
    backgroundColor: '#1e1e1e',
    show: false,
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', event => event.preventDefault());
  win.on('close', event => {
    if (approvedWindowClosures.has(win)) return;
    event.preventDefault();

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

    if (win === window) {
      const survivor = mainWindows()[0];
      if (survivor) window = survivor;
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

function loadWorkspace(win: BrowserWindow, query: Record<string, string> = {}): Promise<void> {
  const ready = win.loadFile(join(__dirname, 'index.html'), { query: { ...query, locale: getLocale() } });
  workspaceLoads.set(win, ready);
  return ready;
}

function activateWorkspace(win: BrowserWindow): void {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

async function showZone(mode: 'review' | 'system', target: ZoneActivation): Promise<boolean> {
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
  if (win.isDestroyed()) return false;

  hideOnClose.delete(win);
  pendingCloseRequests.delete(win);
  activateWorkspace(win);
  win.webContents.send('reading:zone-activate', target);
  return true;
}

function optionalZoneTarget(value: unknown): string | undefined {
  if (value == null) return undefined;
  if (typeof value !== 'string' || !value.trim()) throw Error(t('无效请求。'));
  return value;
}

ipcMain.handle('reading:review-window', (event, target: unknown) => {
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  const value = optionalZoneTarget(target);
  return showZone('review', value ? (value.startsWith('review-deck:') ? { deckId: value } : { cardId: value }) : {});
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
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  const targetId = optionalZoneTarget(cardId);
  let todo = mainWindows().find(win => win !== reviewWindow && win !== systemWindow);
  if (!todo) {
    todo = createWorkspaceWindow(false);
    window = todo;
    const ready = loadWorkspace(todo);
    const created = todo;
    void ready.catch(() => {
      if (!created.isDestroyed()) created.destroy();
    });
  }
  await workspaceLoads.get(todo);
  if (todo.isDestroyed()) return false;
  activateWorkspace(todo);
  if (targetId) todo.webContents.send('reading:focus-todo-card', targetId);
  return true;
});

function closeCardWindowFor(sender: WebContents) {
  const target = windowOf(sender);
  if (target && cardWindows.has(target)) target.close();
}
ipcMain.handle('reading:card-window', (event, payload: unknown) => {
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  const id = String((payload as any)?.id || '');
  if (!id) throw Error(t('卡片编号无效。'));
  openCardWindow(id);
  return true;
});
ipcMain.handle('reading:browser-window', (event, payload: unknown) => {
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  const rawZone = (payload as any)?.zone;
  const zone = rawZone === 'review' || rawZone === 'system' ? rawZone : 'main';
  openBrowserWindow(
    (payload as any)?.status === 'conflict' ? 'conflict' : undefined,
    typeof (payload as any)?.cardId === 'string' ? (payload as any).cardId || null : null,
    zone,
  );
  return true;
});
ipcMain.handle('reading:add-card-window', (event, payload: unknown) => {
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  const reviewDeckId = String((payload as any)?.reviewDeckId || (payload as any)?.folderId || '') || null;
  openAddCardWindow(reviewDeckId);
  return true;
});
ipcMain.handle('reading:statistics-window', (event, payload: unknown) => {
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  const folderId =
    typeof (payload as any)?.folderId === 'string' && (payload as any).folderId ? (payload as any).folderId : null;
  const tab = (payload as any)?.tab === 'reading' ? 'reading' : 'review';
  openStatisticsWindow(folderId, tab);
  return true;
});
ipcMain.handle('reading:graph-window', (event, payload: unknown) => {
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  const scope = (payload as any)?.scope === 'local' ? 'local' : 'global';
  const centerId =
    typeof (payload as any)?.centerId === 'string' && (payload as any).centerId ? (payload as any).centerId : null;
  const folderId =
    typeof (payload as any)?.folderId === 'string' && (payload as any).folderId ? (payload as any).folderId : null;
  openGraphWindow(scope, centerId, folderId);
  return true;
});
ipcMain.on('reading:card-window-close', event => closeCardWindowFor(event.sender));

ipcMain.on('reading:close-ready', event => {
  const target = windowOf(event.sender);
  if (!target) return;

  if ((target === reviewWindow || target === systemWindow) && !pendingCloseRequests.has(target)) return;
  pendingCloseRequests.delete(target);

  if (hideOnClose.delete(target)) {
    target.hide();
    return;
  }
  if (workspaceWindows.has(target)) approvedWindowClosures.add(target);
  else approvedCardClosures.add(target);
  target.close();
});

const closeTerminals = registerTerminalHost(
  ipcMain,
  () => liveWindow(),
  () => dataDir,
);

let backupService: ReturnType<typeof createBackupService> | undefined;
let syncService: ReturnType<typeof createSyncService> | undefined;
let snapshotQueue = Promise.resolve();

ipcMain.handle('reading:libraries-list', event => {
  if (!isOurWindow(event.sender)) throw Error(t('无效请求。'));
  return readLibraryRegistry(stateDir);
});
ipcMain.handle('reading:libraries-create', async (event, name: unknown, customPath: unknown) => {
  const owner = windowOf(event.sender);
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
  const owner = windowOf(event.sender);
  if (!owner || !workspaceWindows.has(owner)) throw Error(t('无效请求。'));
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
  if (!isOurWindow(event.sender) || typeof id !== 'string' || typeof name !== 'string') throw Error(t('无效请求。'));
  return renameLibraryEntry(stateDir, id, name);
});
ipcMain.handle('reading:libraries-set-sync', async (event, id: unknown, enabled: unknown) => {
  if (!isOurWindow(event.sender) || typeof id !== 'string' || typeof enabled !== 'boolean') {
    throw Error(t('无效请求。'));
  }
  const result = setLibrarySyncEnabled(stateDir, id, enabled);
  if (result.registry.activeId === id) {
    await syncService?.refreshLibrarySyncState();
  }
  return result;
});
ipcMain.handle('reading:libraries-remove', (event, id: unknown) => {
  if (!isOurWindow(event.sender) || typeof id !== 'string') throw Error(t('无效请求。'));
  return removeLibraryEntry(stateDir, dataDir, id);
});
ipcMain.handle('reading:libraries-switch', async (event, id: unknown) => {
  if (!isOurWindow(event.sender) || typeof id !== 'string') throw Error(t('无效请求。'));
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
    for (const cardWin of [...cardWindows]) {
      if (!cardWin.isDestroyed()) {
        approvedCardClosures.add(cardWin);
        cardWin.close();
      }
    }
    for (const extraWin of [...workspaceWindows]) {
      if (extraWin !== window && !extraWin.isDestroyed()) extraWin.close();
    }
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
      if (window && !window.isDestroyed()) window.webContents.reloadIgnoringCache();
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
ipcMain.handle('reading:libraries-export', async (event, target: unknown) => {
  const owner = windowOf(event.sender);
  if (!owner || !workspaceWindows.has(owner)) throw Error(t('无效请求。'));
  const registry = readLibraryRegistry(stateDir);
  const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
  const libraryName = active?.name || t('默认库');
  const safeBase = libraryName.replace(/[\\/:*?"<>|]/g, '_') + '.kasaneri';
  const destination =
    typeof target === 'string' && target.trim()
      ? target.trim()
      : (
          await dialog.showSaveDialog(owner, {
            title: t('导出资料库'),
            defaultPath: safeBase,
            filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
          })
        ).filePath;
  if (!destination) return { ok: false, cancelled: true };
  const path = await withSnapshot(() => exportLibraryPackage(libraryDir, libraryName, destination));
  return { ok: true, path };
});
ipcMain.handle('reading:libraries-export-to-library', async (event, targetLibraryId: unknown) => {
  const owner = windowOf(event.sender);
  if (!owner || !workspaceWindows.has(owner) || typeof targetLibraryId !== 'string' || !targetLibraryId.trim()) {
    throw Error(t('无效请求。'));
  }
  const registry = readLibraryRegistry(stateDir);
  const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
  const target = registry.libraries.find(entry => entry.id === targetLibraryId);
  if (!target) throw Error(t('找不到指定的资料库。'));
  if (target.id === registry.activeId) throw Error(t('不能导出到当前正在打开的资料库。'));
  const sourceName = active?.name || t('默认库');
  const targetPaths = resolveLibraryPaths(dataDir, target);
  const stage = await mkdtemp(join(tmpdir(), 'kn-lib-direct-'));
  try {
    const snapDir = await withSnapshot(() => writeSnapshot(libraryDir, stage));
    const report = await call<{
      folderId: string;
      folderTitle: string;
      cards: number;
      folders: number;
      assets: number;
      reviews: number;
    }>('mergeIntoTargetLibrary', {
      sourceLibraryDir: join(snapDir, 'library'),
      targetLibraryDir: targetPaths.libraryDir,
      libraryName: sourceName,
    });
    return { ok: true, targetName: target.name, report };
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
});
ipcMain.handle('reading:libraries-export-cards', async (event, rawOptions: unknown) => {
  const owner = windowOf(event.sender);
  if (!owner || !rawOptions || typeof rawOptions !== 'object') throw Error(t('无效请求。'));
  const opts = rawOptions as {
    ids?: unknown;
    mode?: unknown;
    target?: unknown;
    targetLibraryId?: unknown;
    targetPath?: unknown;
  };
  const ids = Array.isArray(opts.ids)
    ? opts.ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
  const mode = opts.mode === 'move' ? 'move' : opts.mode === 'keep' ? 'keep' : null;
  const target = opts.target === 'library' ? 'library' : opts.target === 'file' ? 'file' : null;
  if (!ids.length || !mode || !target) throw Error(t('无效请求。'));

  const registry = readLibraryRegistry(stateDir);
  const active = registry.libraries.find(entry => entry.id === registry.activeId) ?? registry.libraries[0];
  const sourceName = active?.name || t('默认库');

  let destinationFile = '';
  let targetEntry: (typeof registry.libraries)[number] | undefined;

  if (target === 'file') {
    if (typeof opts.targetPath === 'string' && opts.targetPath.trim()) {
      destinationFile = opts.targetPath.trim();
    } else {
      const safeBase = sourceName.replace(/[\\/:*?"<>|]/g, '_') + '-cards.kasaneri';
      const picked = await dialog.showSaveDialog(owner, {
        title: mode === 'move' ? t('移除导出为资料库文件') : t('保留导出为资料库文件'),
        defaultPath: safeBase,
        filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
      });
      if (picked.canceled || !picked.filePath) return { ok: false, cancelled: true };
      destinationFile = picked.filePath;
    }
  } else {
    const targetId = typeof opts.targetLibraryId === 'string' ? opts.targetLibraryId.trim() : '';
    targetEntry = registry.libraries.find(entry => entry.id === targetId);
    if (!targetEntry) throw Error(t('找不到指定的资料库。'));
    if (targetEntry.id === registry.activeId) throw Error(t('不能导出到当前正在打开的资料库。'));
  }

  const stage = await mkdtemp(join(tmpdir(), 'kn-cards-export-'));
  const stagedLibDir = join(stage, 'library');
  try {
    const staged = await call<{
      cards: number;
      folders: number;
      assets: number;
      reviews: number;
      exportedCardIds: string[];
      removableFolderIds: string[];
    }>('exportCardsStage', { ids, targetLibraryDir: stagedLibDir });

    let outPath: string | undefined;
    let outTargetName: string | undefined;
    let outCards = staged.cards;
    let outFolders = staged.folders;
    let outAssets = staged.assets;
    let outReviews = staged.reviews;

    if (target === 'file') {
      outPath = await exportLibraryPackage(stagedLibDir, sourceName, destinationFile);
    } else {
      const targetPaths = resolveLibraryPaths(dataDir, targetEntry!);
      const merged = await call<{
        folderId: string;
        folderTitle: string;
        cards: number;
        folders: number;
        assets: number;
        reviews: number;
      }>('mergeIntoTargetLibrary', {
        sourceLibraryDir: stagedLibDir,
        targetLibraryDir: targetPaths.libraryDir,
        libraryName: sourceName,
      });
      outTargetName = targetEntry!.name;
      outCards = merged.cards;
      outFolders = merged.folders;
      outAssets = merged.assets;
      outReviews = merged.reviews;
    }

    let removedCount = 0;
    if (mode === 'move') {
      const removed = await call<{ removed: number }>('removeExportedCards', {
        cardIds: staged.exportedCardIds,
        folderIds: staged.removableFolderIds,
      });
      removedCount = removed.removed;
      notifyLocalChange('removeExportedCards');
      broadcastMain('reading:node-removed', null, null);
      broadcastMain('reading:study-changed', false, true, true);
    }

    return {
      ok: true,
      path: outPath,
      targetName: outTargetName,
      cards: outCards,
      folders: outFolders,
      assets: outAssets,
      reviews: outReviews,
      removed: removedCount,
    };
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
});
ipcMain.handle('reading:libraries-import-new', async (event, source: unknown) => {
  const owner = windowOf(event.sender);
  if (!owner || !workspaceWindows.has(owner)) throw Error(t('无效请求。'));
  const filePath =
    typeof source === 'string' && source.trim()
      ? source.trim()
      : (
          await dialog.showOpenDialog(owner, {
            title: t('选择要导入的资料库文件（.kasaneri）'),
            properties: ['openFile'],
            filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
          })
        ).filePaths[0];
  if (!filePath) return { ok: false, cancelled: true };
  const imported = await importLibraryAsNew(stateDir, dataDir, filePath);
  return { ok: true, ...imported };
});
ipcMain.handle('reading:libraries-import-merge', async (event, source: unknown) => {
  const owner = windowOf(event.sender);
  if (!owner || !workspaceWindows.has(owner)) throw Error(t('无效请求。'));
  const filePath =
    typeof source === 'string' && source.trim()
      ? source.trim()
      : (
          await dialog.showOpenDialog(owner, {
            title: t('选择要合并到当前库的资料库文件（.kasaneri）'),
            properties: ['openFile'],
            filters: [{ name: 'Kasaneri Library', extensions: ['kasaneri'] }],
          })
        ).filePaths[0];
  if (!filePath) return { ok: false, cancelled: true };
  const extracted = await extractLibraryPackage(filePath);
  try {
    const report = await call<{
      folderId: string;
      folderTitle: string;
      cards: number;
      folders: number;
      assets: number;
      reviews: number;
    }>('mergeLibrary', {
      sourceLibraryDir: extracted.libraryDir,
      libraryName: extracted.libraryName,
    });
    notifyLocalChange('mergeLibrary');
    setTimeout(() => {
      if (window && !window.isDestroyed()) window.webContents.reloadIgnoringCache();
    }, 30);
    return { ok: true, report };
  } finally {
    await extracted.cleanup();
  }
});

function withSnapshot<T>(run: () => Promise<T>): Promise<T> {
  const work = snapshotQueue.then(async () => {
    if (shuttingDown || librarySwitching) throw Error(t('资料库正在关闭或重启。'));
    await waitForDatabase();
    return run();
  });
  snapshotQueue = work.then(
    () => {},
    () => {},
  );
  return work;
}
const exportSnapshot = (destination: string) => withSnapshot(() => writeSnapshot(libraryDir, destination));
registerSnapshotIpc({
  libraryDir: () => libraryDir,
  windowOf,
  isWorkspaceWindow: win => workspaceWindows.has(win),
  withSnapshot,
  exportSnapshot,
  isShuttingDown: () => shuttingDown,
  isLibrarySwitching: () => librarySwitching,
  setLibrarySwitching: value => {
    librarySwitching = value;
  },
  closeDatabase,
  bootDatabase,
  writeLog,
  relaunch: () => {
    setTimeout(() => {
      app.relaunch();
      app.exit(0);
    }, 600);
  },
});

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    const target = mainWindows()[0] ?? window;
    if (target && !target.isDestroyed()) {
      if (target.isMinimized()) target.restore();
      target.focus();
    }
  });
  app
    .whenReady()
    .then(async () => {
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
        if (!startup) {
          app.quit();
          return;
        }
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
        await call('settingSet', {
          key: 'backupSettings',
          value: { ...defaultBackupConfig, enabled: backup, folder: join(dataDir, 'backups') },
        });
        await call('settingSet', {
          key: 'syncSettings',
          value: { enabled: sync, startEnabled: sync, port: 38641, peers: [] },
        });
        saveStartupConfiguration(startupFile, { dataDir });
      }
      const buildIdentity = (() => {
        try {
          return parseBuildIdentity(JSON.parse(readFileSync(join(__dirname, 'manifest.json'), 'utf8')));
        } catch {
          return null;
        }
      })();
      const createdSyncService = createSyncService({
        contentSync: true,
        call,
        waitForDatabase,
        dataDir,
        stateDir,
        writeLog,
        getVersion: () => app.getVersion(),
        getBuild: () => buildIdentity,
        isDatabaseRunning: () => Boolean(database?.available) && !librarySwitching,
        isLibrarySyncEnabled: () => isLibrarySyncEnabled(readLibraryRegistry(stateDir)),
        isMainWindow: sender => {
          const owner = windowOf(sender);
          return !!owner && workspaceWindows.has(owner);
        },
        isOurWindow,
        isEditingElsewhere: (sender, nodeId) => protectedCards(sender.id).has(nodeId),
      });
      syncService = createdSyncService;
      createdSyncService.registerIpc(ipcMain);
      notifyLocalChange = action => createdSyncService.notifyLocalChange(action);
      await createdSyncService.loadSettings();
      backupService = createBackupService({
        dataDir,
        call,
        isOurWindow,
        exportSnapshot,
        chooseFolder: () => pickDirectory(t('选择备份文件夹'), true),
      });
      backupService.registerIpc(ipcMain);
      await backupService.loadSettings();
      backupService.start();

      const runTrashCleanup = () => {
        void call<TrashActions['trashCleanup']['output']>('trashCleanup')
          .then(result => {
            if (result.purged > 0) notifyLocalChange('trashCleanup');
          })
          .catch(() => {});
      };
      runTrashCleanup();
      setInterval(runTrashCleanup, 6 * 3600 * 1000);
      protocol.handle(
        'reading-asset',
        assetHandler(() => libraryDir, call),
      );
      window = createWorkspaceWindow(false);
      await loadWorkspace(window);
    })
    .catch(error => {
      dialog.showErrorBox(t('程序启动失败'), String(error));
      app.quit();
    });
  app.on('window-all-closed', async () => {
    if (!window) return;
    shuttingDown = true;
    try {
      await backupService?.stop();
      await snapshotQueue;
    } catch (error) {
      writeLog(t('资料库进程'), error);
    } finally {
      try {
        closeTerminals();
      } finally {
        await closeDatabase().catch(error => writeLog(t('资料库进程'), error));
        app.quit();
      }
    }
  });
}
