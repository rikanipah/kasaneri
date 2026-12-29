/** 向渲染进程暴露编辑、窗口、同步和备份的受限桥接接口。 */
import { applyWindowTheme, installGradeStyle } from './window-theme';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import { t } from '../core/i18n';
import type { ActionName, Asset, ReadingBridge } from '../core/model';
import type { WebImageError } from './assets';

installGradeStyle();

const bridge: ReadingBridge = {
  request: (async (action: ActionName, payload?: unknown) => {
    const result = await ipcRenderer.invoke('reading:request', action, payload);
    if (action === 'configGet') applyWindowTheme(result.settings.theme);
    return result;
  }) as ReadingBridge['request'],
  readingPointName: (desired, existing) => {
    const reply = ipcRenderer.sendSync('reading:reading-point-name', { desired, existing }) as
      | { name?: unknown; error?: unknown }
      | undefined;
    if (!reply || typeof reply.name !== 'string') {
      throw Error(typeof reply?.error === 'string' ? reply.error : t('无效请求。'));
    }
    return reply.name;
  },
  uiStateGet: key => ipcRenderer.invoke('reading:ui-state-get', key),
  uiStateSet: (key, value) => ipcRenderer.invoke('reading:ui-state-set', key, value),
  getLanguage: () => ipcRenderer.invoke('reading:language-get'),
  setLanguage: value => ipcRenderer.invoke('reading:language-set', value),
  async importFiles(files) {
    const entries = [];
    for (const file of files) {
      const path = webUtils.getPathForFile(file);
      entries.push(
        path ? { path, name: file.name } : { name: file.name, bytes: new Uint8Array(await file.arrayBuffer()) },
      );
    }
    return ipcRenderer.invoke('reading:import-files', entries);
  },
  saveTable: (format, text) => ipcRenderer.invoke('reading:save-table', format, text),
  importWebImage: async source => {
    const result: Asset[] | Pick<WebImageError, 'code' | 'message' | 'status'> = await ipcRenderer.invoke(
      'reading:import-web-image',
      source,
    );
    if (Array.isArray(result)) return result;
    // 跨隔离上下文时 Error 自定义属性可能丢失。保留错误码和现有编辑器的 String(error) 提示。
    const { code, message, status } = result;
    throw { code, message, status, toString: () => message };
  },
  mediaUrl: id => 'reading-asset://local/' + id,
  windowAction: action => ipcRenderer.send('reading:window', action),
  editAction: action => ipcRenderer.send('reading:edit-action', action),

  platform: process.platform,

  openCardWindow: id => ipcRenderer.invoke('reading:card-window', { id }),

  pickCard: options => ipcRenderer.invoke('reading:pick-card', options),
  cardPickerOptions: () => ipcRenderer.invoke('reading:picker-options'),
  finishCardSelection: selection => ipcRenderer.invoke('reading:picker-finish', { selection }),
  openBrowserWindow: (status, cardId, zone) => ipcRenderer.invoke('reading:browser-window', { status, cardId, zone }),
  openAddCardWindow: reviewDeckId =>
    ipcRenderer.invoke('reading:add-card-window', { reviewDeckId: reviewDeckId ?? null }),
  openStatisticsWindow: (folderId, tab) =>
    ipcRenderer.invoke('reading:statistics-window', { folderId: folderId ?? null, tab: tab ?? 'review' }),
  openGraphWindow: options => ipcRenderer.invoke('reading:graph-window', options ?? {}),
  openSyncWindow: () => ipcRenderer.invoke('reading:sync-window'),
  onSyncSettings: callback => {
    ipcRenderer.on('reading:sync-settings', (_event, target) => callback(target === 'libraries' ? target : undefined));
  },
  openReviewWindow: deckId => ipcRenderer.invoke('reading:review-window', deckId),
  openSystemWindow: folderId => ipcRenderer.invoke('reading:system-window', folderId),
  focusTodoCard: (cardId?: string | null) => ipcRenderer.invoke('reading:focus-todo-card', cardId ?? null),
  onFocusTodoCard: callback => {
    ipcRenderer.on('reading:focus-todo-card', (_event, cardId) => callback(cardId));
  },
  onZoneActivate: callback => {
    ipcRenderer.on('reading:zone-activate', (_event, target) => callback(target));
  },
  closeCardWindow: () => ipcRenderer.send('reading:card-window-close'),
  onCloseRequested: callback => ipcRenderer.on('reading:close-requested', () => callback()),
  onExportParameters: callback => {
    ipcRenderer.on('reading:export-parameters', async (_event, token: string, options) => {
      let choice: boolean | null = null;
      try {
        choice = await callback(options);
      } catch {
        choice = null;
      } finally {
        ipcRenderer.send('reading:export-choice', token, typeof choice === 'boolean' ? 0 : options.cancelId, choice);
      }
    });
  },
  onSwitchSave: callback => {
    ipcRenderer.on(
      'reading:switch-save',
      async (_event, token: string, phase: 'save' | 'verify' | 'cancel', allowPreferences?: boolean) => {
        let ok = false;
        try {
          ok = await callback(token, phase, allowPreferences === true);
        } catch {
          ok = false;
        } finally {
          if (phase !== 'cancel') ipcRenderer.send('reading:switch-ready', token, phase, ok);
        }
      },
    );
  },
  onCardMoveSave: callback => {
    ipcRenderer.on('reading:card-move-save', async (_event, token: string, cards: string[] | null) => {
      let ok = false;
      try {
        ok = await callback(token, cards);
      } catch {
        ok = false;
      } finally {
        if (cards) ipcRenderer.send('reading:card-move-saved', token, ok);
      }
    });
  },
  confirmClose: () => ipcRenderer.send('reading:close-ready'),
  readEditorCard: (slot, id) => ipcRenderer.invoke('reading:editor-card', slot, id),
  setEditorCard: (slot, id) => ipcRenderer.send('reading:editor-active', slot, id),
  onNodeRenamed: callback => ipcRenderer.on('reading:node-renamed', (_event, id, title) => callback(id, title)),
  onDirectoryMoved: callback => ipcRenderer.on('reading:directory-moved', (_event, parentIds) => callback(parentIds)),
  onNodeRemoved: callback =>
    ipcRenderer.on('reading:node-removed', (_event, parentId, destinationId) => callback(parentId, destinationId)),
  onCardSaved: callback => ipcRenderer.on('reading:card-saved', (_event, input) => callback(input)),
  onStorageError: callback => ipcRenderer.on('reading:storage-error', (_event, text) => callback(text)),
  onAssetTrashChanged: callback => {
    const listener = () => callback();
    ipcRenderer.on('reading:asset-trash-changed', listener);
    return () => ipcRenderer.removeListener('reading:asset-trash-changed', listener);
  },
  onStudyChanged: callback =>
    ipcRenderer.on('reading:study-changed', (_event, settings, relationsChanged, zonesChanged) =>
      callback(settings, relationsChanged, zonesChanged),
    ),
  onSyncedContent: callback =>
    ipcRenderer.on('reading:synced-content', (_event, applied, parentId, nodeId) =>
      callback(applied, parentId, nodeId),
    ),

  launch: request => ipcRenderer.invoke('reading:launch', request),

  terminalNew: request => ipcRenderer.invoke('reading:terminal:new', request),
  terminalInput: (id, data) => ipcRenderer.send('reading:terminal:input', { id, data }),
  terminalResize: (id, cols, rows) => ipcRenderer.send('reading:terminal:resize', { id, cols, rows }),
  terminalKill: id => ipcRenderer.send('reading:terminal:kill', { id }),
  onTerminalData: callback =>
    ipcRenderer.on('reading:terminal:data', (_event, payload) => callback(payload as { id: string; data: string })),
  onTerminalExit: callback =>
    ipcRenderer.on('reading:terminal:exit', (_event, payload) => callback(payload as { id: string })),

  exportSnapshot: target => ipcRenderer.invoke('reading:snapshot:export', target),
  importSnapshot: source => ipcRenderer.invoke('reading:snapshot:import', source),
  openLibraryWindow: id => ipcRenderer.invoke('reading:library-window', id),
  manageLibraries: () => ipcRenderer.invoke('reading:manage-libraries'),
  librariesList: () => ipcRenderer.invoke('reading:libraries-list'),
  librariesCreate: (name, customPath) => ipcRenderer.invoke('reading:libraries-create', name, customPath),
  librariesOpenFolder: folderPath => ipcRenderer.invoke('reading:libraries-open-folder', folderPath),
  librariesPreview: (id, name) => ipcRenderer.invoke('reading:libraries-preview', id, name),
  librariesRename: (id, name) => ipcRenderer.invoke('reading:libraries-rename', id, name),
  librariesSetSync: (id, enabled) => ipcRenderer.invoke('reading:libraries-set-sync', id, enabled),
  librariesRemove: (id, mode, sharedId, path) =>
    ipcRenderer.invoke('reading:libraries-remove', id, mode, sharedId, path),
  librariesSwitch: id => ipcRenderer.invoke('reading:libraries-switch', id),
  librariesExport: target => ipcRenderer.invoke('reading:libraries-export', target),
  librariesExportToLibrary: targetLibraryId =>
    ipcRenderer.invoke('reading:libraries-export-to-library', targetLibraryId),
  librariesExportCards: options => ipcRenderer.invoke('reading:libraries-export-cards', options),
  librariesImportNew: (source, legacy) => ipcRenderer.invoke('reading:libraries-import-new', source, legacy),
  librariesImportMerge: source => ipcRenderer.invoke('reading:libraries-import-merge', source),

  syncConfigure: config => ipcRenderer.invoke('sync:configure', config),
  syncNow: () => ipcRenderer.invoke('sync:now'),
  syncFullContent: () => ipcRenderer.invoke('sync:full-content'),
  syncStatus: (light?: boolean) => ipcRenderer.invoke('sync:status', { light: Boolean(light) }),
  syncTestPeer: address => ipcRenderer.invoke('sync:test-peer', address),
  syncClearRatings: () => ipcRenderer.invoke('sync:clear-ratings'),
  syncChooseRatings: input => ipcRenderer.invoke('sync:choose-ratings', input),
  syncConflicts: () => ipcRenderer.invoke('sync:conflicts'),
  syncPointIssues: after => ipcRenderer.invoke('sync:point-issues', after),
  syncConflictHistory: () => ipcRenderer.invoke('sync:conflict-history'),
  syncPeerCardHistory: input => ipcRenderer.invoke('sync:peer-card-history', input),
  syncResolveConflict: (file, choice) => ipcRenderer.invoke('sync:resolve-conflict', file, choice),
  syncChooseContent: (nodeId, heads, selected) => ipcRenderer.invoke('sync:choose-content', nodeId, heads, selected),
  syncDiscardContent: (nodeId, heads) => ipcRenderer.invoke('sync:discard-content', nodeId, heads),
  syncResolveStructure: input => ipcRenderer.invoke('sync:resolve-structure', input),
  syncSettingsConflicts: (summary?: true) => ipcRenderer.invoke('sync:settings-conflicts', summary),
  syncResolveSettingsConflict: (key, choice) => ipcRenderer.invoke('sync:resolve-settings-conflict', key, choice),

  backupStatus: () => ipcRenderer.invoke('backup:status'),
  forceSync: () => ipcRenderer.invoke('reading:force-sync'),
  archives: (action, id) => ipcRenderer.invoke('archive:manage', action, id),
  compareArchive: (id, offset, group) => ipcRenderer.invoke('archive:manage', 'compare', id, offset, group),
  backupChooseFolder: () => ipcRenderer.invoke('backup:choose'),
  backupNow: (taskId?: string) =>
    taskId === undefined ? ipcRenderer.invoke('backup:now') : ipcRenderer.invoke('backup:now', taskId),
  onImportCommit: callback => {
    const listener = (_event: Electron.IpcRendererEvent, taskId: string) => callback(taskId);
    ipcRenderer.on('reading:import-commit', listener);
    return () => ipcRenderer.removeListener('reading:import-commit', listener);
  },
  cancelBrowserBatch: () => ipcRenderer.invoke('reading:cancel-browser-batch'),
  cancelTraining: () => ipcRenderer.invoke('reading:cancel-training'),
  cancelFileImport: taskId => ipcRenderer.invoke('reading:cancel-import', taskId),
  backupCancel: (taskId: string) => ipcRenderer.invoke('backup:cancel', taskId),
  onBackupPhase: callback => {
    const listener = (_event: Electron.IpcRendererEvent, taskId: string, phase: 'copy' | 'pack' | 'publish') =>
      callback(taskId, phase);
    ipcRenderer.on('backup:phase', listener);
    return () => ipcRenderer.removeListener('backup:phase', listener);
  },
};
contextBridge.exposeInMainWorld('reading', bridge);
