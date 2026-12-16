/** 同步窗口只开放状态与同步控制，资料库增删改回主窗口确认。 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('syncOverview', {
  read: () =>
    Promise.all([ipcRenderer.invoke('reading:libraries-list'), ipcRenderer.invoke('sync:status', { light: true })]),
  storage: () => ipcRenderer.invoke('sync:storage'),
  manage: (command: unknown) => ipcRenderer.invoke('sync:manage', command),
  setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke('reading:libraries-set-sync', id, enabled),
  libraries: () => ipcRenderer.invoke('reading:sync-action', 'libraries'),
  shares: (command: unknown) => ipcRenderer.invoke('sync:shares', command),
  devices: (command: unknown) => ipcRenderer.invoke('sync:devices', command),
  settings: () => ipcRenderer.invoke('reading:sync-action', 'settings'),
  conflicts: () => ipcRenderer.invoke('reading:sync-action', 'conflicts'),
});
