/** 主进程核心 IPC 宿主：管理 Worker 请求分发、编辑锁保护、本机状态与终端。 */
import type { IpcMain, WebContents } from 'electron';
import { ACTION_NAMES } from '../../core/action-contracts';
import { getLocale, parseLocale, t } from '../../core/i18n';
import type { EditorSlot } from '../../core/model';
import type { DatabaseClient } from '../database-client';
import type { LocalUiState } from '../local-state';
import { registerMainRequests } from '../main-requests';
import { registerTerminalHost } from '../terminal-host';
import type { WindowHost } from '../window-host';
import { createCardMoveSave, type CardMoveLease } from './card-move-save';
import { uniqueReadingPointName } from '../../data/repositories';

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
  'gradeTreeReading',
  'reviewUndo',
  'recordForgotten',
  'resetMemory',
  'resetTodoMemory',
  'clearMemoryHistory',
  'reviewAgainDependents',
  'pauseCard',
  'undoPauseCard',
  'setStudyEnabled',
  'setStudyEnabledBatch',
  'restoreStudyEnabledBatch',
  'enrollReadingCard',
  'undoReadingEnrollment',
  'setTodoBuried',
  'setPushEnabled',
  'readingUnqueue',
  'buryCard',
  'undoBuryCard',
  'setCardHold',
  'setRetentionBatch',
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

export interface IpcHostOptions {
  windows: WindowHost;
  uiState: LocalUiState;
  getPaths: () => { dataDir: string; libraryDir: string };
  activeDatabase: () => DatabaseClient;
  writeLog: (label: string, error: unknown) => void;
  isShuttingDown: () => boolean;
}

export interface IpcHost {
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  protectedCards: (except?: number) => Set<string>;
  prepareCardMove: (owner: WebContents, cards: string[]) => Promise<CardMoveLease>;
  setNotifyLocalChange: (fn: (action: string) => void) => void;
  closeTerminals: () => void;
  registerIpc: (ipcMain: IpcMain) => void;
}

export function createIpcHost(options: IpcHostOptions): IpcHost {
  const { windows, uiState, getPaths, activeDatabase, writeLog, isShuttingDown } = options;
  const editorCards = new Map<number, Map<EditorSlot, Set<string>>>();
  const cardMoves = createCardMoveSave(ids => {
    const targets = new Map<WebContents, string[]>();
    for (const win of windows.allWindows()) {
      if (win.isDestroyed()) continue;
      const wc = win.webContents;
      const slots = editorCards.get(wc.id);
      if (!slots || wc.isDestroyed()) continue;
      const matched = new Set<string>();
      for (const cards of slots.values()) for (const id of cards) if (ids.has(id)) matched.add(id);
      if (matched.size) targets.set(wc, [...matched]);
    }
    return targets;
  });
  let contentRequestId = 0;
  let lastContentReport = 0;
  let waitingForEditors: string[] = [];
  let waitingClient: DatabaseClient | undefined;
  let contentRetry: ReturnType<typeof setTimeout> | undefined;
  let notifyLocalChangeFn: (action: string) => void = () => {};
  let closeTerminalsFn = () => {};

  const waitForDatabase = async () => activeDatabase().ready;

  function protectedCards(except?: number): Set<string> {
    const ids = new Set<string>();
    for (const [sender, slots] of editorCards) {
      if (sender === except) continue;
      for (const cards of slots.values()) for (const id of cards) ids.add(id);
    }
    return ids;
  }

  function retryAfterEditing(): void {
    const owner = waitingClient;
    if (isShuttingDown() || contentRetry || !owner?.available || !waitingForEditors.length) return;
    const protectedIds = protectedCards();
    if (waitingForEditors.every(id => protectedIds.has(id))) return;
    contentRetry = setTimeout(() => {
      contentRetry = undefined;
      if (!isShuttingDown() && owner.available && owner === waitingClient)
        void call('syncContentApply').catch(error => writeLog(t('同步写回重试'), error));
    }, 0);
  }

  async function call<T = unknown>(action: string, payload?: unknown): Promise<T> {
    const client = activeDatabase();
    if (action === 'syncPointsReceive' || action === 'syncPointsExport') {
      const result = await client.request<typeof action, T>(action, {
        ...(payload as object),
        protectedIds: [...protectedCards()],
      });
      if (action === 'syncPointsReceive' && client.available && (result as { applied: number }).applied)
        windows.broadcastMain('reading:synced-content', true);
      return result;
    }
    if (action === 'syncRestoreBranch' || action === 'syncDeleteBranch') {
      const result = await client.request<typeof action, T>(action, {
        ...(payload as object),
        protectedIds: [...protectedCards()],
      });
      if (client.available) windows.broadcastMain('reading:synced-content', true);
      return result;
    }
    if (action === 'syncContentDelete') {
      const result = await client.request<typeof action, T>(action, {
        ...(payload as object),
        protectedIds: [...protectedCards()],
      });
      if (!client.available) return result;
      const { changed, editing, receipt } = result as {
        changed: boolean;
        editing: boolean;
        receipt: { nodeId: string; status: string };
      };
      if (editing) {
        if (waitingClient !== client) waitingForEditors = [];
        waitingClient = client;
        if (!waitingForEditors.includes(receipt.nodeId)) waitingForEditors.push(receipt.nodeId);
        retryAfterEditing();
      }
      if (changed || receipt.status !== 'applied') windows.broadcastMain('reading:synced-content', changed);
      return result;
    }
    if (action !== 'syncContentApply') {
      const result = await client.request<typeof action, T>(action, payload);
      if (!client.available) return result;
      if (
        [
          'syncApplyOps',
          'syncReplayPending',
          'syncApplyDecisions',
          'syncHistoryExchange',
          'syncSettingsReceive',
          'syncSettingsResolve',
          'syncResolveConflict',
        ].includes(action)
      ) {
        const update = result as { applied?: number | unknown[]; conflicts?: unknown[] };
        const hasApplied = Array.isArray(update?.applied) ? update.applied.length > 0 : Boolean(update?.applied);
        const settings = action === 'syncSettingsReceive' || action === 'syncSettingsResolve';
        if (update?.conflicts?.length) windows.broadcastMain('reading:synced-content', false);
        if (hasApplied || action === 'syncSettingsResolve' || action === 'syncResolveConflict')
          windows.broadcastMain('reading:study-changed', settings, false, hasApplied);
      }
      if (action === 'syncChooseRatings' && result === true) windows.broadcastMain('reading:study-changed', false);
      if (action === 'syncResolveStructure' && (result as { status?: string } | null)?.status === 'applied') {
        const outcome = result as { removal?: { parentId: string | null; destinationId: string | null } };
        if (outcome.removal)
          windows.broadcastMain('reading:node-removed', outcome.removal.parentId, outcome.removal.destinationId);
        else windows.broadcastMain('reading:synced-content', true);
        windows.broadcastMain('reading:study-changed', false);
      }
      if (
        (action === 'syncChooseContent' || action === 'syncDiscardContent') &&
        (result as { status?: string } | null)?.status === 'applied'
      ) {
        windows.broadcastMain('reading:synced-content', true);
        windows.broadcastMain('reading:study-changed', false);
      }
      return result;
    }
    const id = ++contentRequestId;
    const result = await client.request<typeof action, { applied: number; conflicts: number; editingIds?: string[] }>(
      action,
      { protectedIds: [...protectedCards()] },
    );
    if (!client.available) return result as T;
    if (id > lastContentReport) {
      if (waitingClient !== client) {
        clearTimeout(contentRetry);
        contentRetry = undefined;
      }
      waitingClient = client;
      lastContentReport = id;
      waitingForEditors = result.editingIds ?? [];
      retryAfterEditing();
    }
    if (result.applied || result.conflicts) windows.broadcastMain('reading:synced-content', result.applied > 0);
    return result as T;
  }

  function editorSlot(value: unknown): value is EditorSlot {
    return value === 'workspace' || value === 'browser';
  }

  function registerIpc(ipcMain: IpcMain): void {
    cardMoves.bind(ipcMain);
    ipcMain.handle('reading:editor-card', async (event, slot: unknown, id: unknown, light: unknown) => {
      if (!windows.isOurWindow(event.sender) || !editorSlot(slot) || typeof id !== 'string' || !id)
        throw Error(t('无效的卡片请求。'));
      await waitForDatabase();
      if (event.sender.isDestroyed()) return null;
      if (cardMoves.has(id)) throw Error(t('剪切导出') + ' · ' + t('正在处理…'));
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
      if (!windows.isOurWindow(event.sender) || !editorSlot(slot) || (id !== null && typeof id !== 'string')) return;
      const slots = editorCards.get(event.sender.id);
      if (!slots) return;
      if (typeof id === 'string' && slots.get(slot)?.has(id)) slots.set(slot, new Set([id]));
      else slots.delete(slot);
      retryAfterEditing();
    });

    ipcMain.on('reading:reading-point-name', (event, payload: unknown) => {
      if (!windows.isOurWindow(event.sender)) {
        event.returnValue = { error: t('无效请求。') };
        return;
      }
      const data =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? (payload as { desired?: unknown; existing?: unknown })
          : null;
      const desired = data?.desired;
      const existing = data?.existing;
      if (
        typeof desired !== 'string' ||
        desired.length > 1024 ||
        !Array.isArray(existing) ||
        existing.length > 512 ||
        existing.some(value => typeof value !== 'string' || value.length > 1024)
      ) {
        event.returnValue = { error: t('无效请求。') };
        return;
      }
      try {
        event.returnValue = { name: uniqueReadingPointName(desired, existing as string[]) };
      } catch (error) {
        event.returnValue = { error: error instanceof Error ? error.message : String(error) };
      }
    });
    ipcMain.handle('reading:ui-state-get', (event, key: unknown) => {
      if (!windows.isOurWindow(event.sender) || typeof key !== 'string' || !key || key.length > 64)
        throw Error(t('无效的本机状态请求。'));
      return uiState.get(key);
    });
    ipcMain.handle('reading:ui-state-set', (event, key: unknown, value: unknown) => {
      if (!windows.isOurWindow(event.sender) || typeof key !== 'string' || !key || key.length > 64)
        throw Error(t('无效的本机状态请求。'));
      if (key === 'darkGradeStyle' && (typeof value !== 'string' || !/^s[1-4]$/.test(value)))
        throw Error(t('无效请求。'));
      uiState.set(key, value);
      if (key === 'darkGradeStyle') windows.broadcastMain('reading:grade-style', value);
    });
    ipcMain.handle('reading:language-get', event => {
      if (!windows.isOurWindow(event.sender)) throw Error(t('无效请求。'));
      return parseLocale(uiState.get('language')) ?? getLocale();
    });
    ipcMain.handle('reading:language-set', (event, value: unknown) => {
      const language = parseLocale(value);
      if (!windows.isOurWindow(event.sender) || !language) throw Error(t('无效请求。'));
      uiState.set('language', language);
    });

    const allowed = new Set<string>(ACTION_NAMES);
    registerMainRequests(
      {
        paths: { dataDir: () => getPaths().dataDir, libraryDir: () => getPaths().libraryDir },
        actions: { allowed, studyViewActions, relationViewActions, zoneViewActions },
        windows: {
          isOurWindow: windows.isOurWindow,
          windowOf: windows.windowOf,
          isWorkspaceWindow: windows.isWorkspaceWindow,
          allWindows: windows.allWindows,
          openCardWindow: windows.openCardWindow,
          prepareSnapshotRestore: windows.prepareSnapshotRestore,
          openPickerWindow: key =>
            windows.openChildWindow(
              key,
              { browser: '1', picker: '1' },
              { width: 1280, height: 840, minWidth: 880, minHeight: 520 },
            ),
        },
        worker: {
          call,
          waitForDatabase,
          notifyLocalChange: action => notifyLocalChangeFn(action),
          broadcastMain: windows.broadcastMain,
          broadcastOthers: windows.broadcastOthers,
        },
        pickDirectory: windows.pickDirectory,
      },
      ipcMain,
    );

    const close = registerTerminalHost(
      ipcMain,
      () => windows.liveWindow(),
      () => getPaths().dataDir,
    );
    const previous = closeTerminalsFn;
    closeTerminalsFn = () => {
      previous();
      close();
    };
  }

  return {
    call,
    protectedCards,
    prepareCardMove: cardMoves.acquire,
    setNotifyLocalChange: fn => {
      notifyLocalChangeFn = fn;
    },
    closeTerminals: () => closeTerminalsFn(),
    registerIpc,
  };
}
