/** 同步窗口只开放状态与同步控制，资料库增删改回主窗口确认。 */
import './window-theme';
import type { LibraryConflicts, SyncControls } from '../core/model';
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('syncOverview', {
  windowAction: (action: string) => ipcRenderer.send('sync:window', action),
  read: () =>
    Promise.all([ipcRenderer.invoke('reading:libraries-list'), ipcRenderer.invoke('sync:status', { light: true })]),
  inventory: (id: string, sharedId: string) => ipcRenderer.invoke('sync:inventory', id, sharedId),
  storage: () => ipcRenderer.invoke('sync:storage'),
  manage: (command: unknown) => ipcRenderer.invoke('sync:manage', command),
  setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('reading:libraries-set-sync', id, enabled),
  setGroup: (id: string, group: string) => ipcRenderer.invoke('sync:set-library-group', id, group),
  renameLibrary: (id: string, name: string) => ipcRenderer.invoke('sync:rename-library', id, name),
  libraries: () => ipcRenderer.invoke('reading:sync-action', 'libraries'),
  pickDirectory: (defaultPath?: string) => ipcRenderer.invoke('sync:pick-directory', defaultPath),
  addLibraryPath: (folderPath: string) => ipcRenderer.invoke('sync:add-library-path', folderPath),
  moveLibraryPath: (id: string, sharedId: string, folderPath: string) =>
    ipcRenderer.invoke('sync:move-library-path', id, sharedId, folderPath),
  shares: (command: unknown) => ipcRenderer.invoke('sync:shares', command),
  devices: (command: unknown) => ipcRenderer.invoke('sync:devices', command),
  inspectForceSync: (sharedId: string) => ipcRenderer.invoke('sync:force-inspect', sharedId),
  executeForceSync: (sharedId: string, overrideGenerations?: string[]) =>
    ipcRenderer.invoke('sync:force-execute', sharedId, overrideGenerations),
  adoptForceSync: (sharedId: string, confirmation?: unknown) =>
    ipcRenderer.invoke('sync:force-adopt', sharedId, confirmation),
  onForceProgress: (listener: (progress: unknown) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, progress: unknown) => listener(progress);
    ipcRenderer.on('sync:force-progress', handler);
    return () => ipcRenderer.off('sync:force-progress', handler);
  },

  conflicts: (id?: string, sharedId?: string) =>
    sharedId
      ? ipcRenderer.invoke('sync:browse-library', sharedId, id)
      : ipcRenderer.invoke('reading:sync-action', 'conflicts', id),
  forLibrary: (sharedId: string): LibraryConflicts => {
    const invoke = (key: string, ...args: unknown[]) =>
      ipcRenderer.invoke('sync:library-conflict', sharedId, key, ...args);
    return {
      syncClearRatings: () => invoke('sync:clear-ratings'),
      syncChooseRatings: input => invoke('sync:choose-ratings', input),
      syncConflicts: () => invoke('sync:conflicts'),
      syncPointIssues: after => invoke('sync:point-issues', after),
      syncConflictHistory: () => invoke('sync:conflict-history'),
      syncResolveConflict: (file, choice) => invoke('sync:resolve-conflict', file, choice),
      syncSettingsConflicts: (summary?: true) => invoke('sync:settings-conflicts', summary),
      syncResolveSettingsConflict: (key, choice) => invoke('sync:resolve-settings-conflict', key, choice),
    };
  },
});

const controls: SyncControls = {
  librariesList: () => ipcRenderer.invoke('reading:libraries-list'),
  librariesSetSync: (id, enabled) => ipcRenderer.invoke('reading:libraries-set-sync', id, enabled),
  syncConfigure: config => ipcRenderer.invoke('sync:configure', config),
  syncNow: () => ipcRenderer.invoke('sync:now'),
  syncFullContent: () => ipcRenderer.invoke('sync:full-content'),
  syncStatus: () => ipcRenderer.invoke('sync:configuration'),
  syncTestPeer: address => ipcRenderer.invoke('sync:test-peer', address),
  syncClearRatings: () => ipcRenderer.invoke('sync:clear-ratings'),
  syncChooseRatings: input => ipcRenderer.invoke('sync:choose-ratings', input),
  syncConflicts: () => ipcRenderer.invoke('sync:conflicts'),
  syncPointIssues: after => ipcRenderer.invoke('sync:point-issues', after),
  syncConflictHistory: () => ipcRenderer.invoke('sync:conflict-history'),
  syncResolveConflict: (file, choice) => ipcRenderer.invoke('sync:resolve-conflict', file, choice),
  syncSettingsConflicts: (summary?: true) => ipcRenderer.invoke('sync:settings-conflicts', summary),
  syncResolveSettingsConflict: (key, choice) => ipcRenderer.invoke('sync:resolve-settings-conflict', key, choice),
};
contextBridge.exposeInMainWorld('syncControls', controls);
