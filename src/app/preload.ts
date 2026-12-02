import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { ReadingBridge } from '../core/model';

const bridge:ReadingBridge={
  request:(action,payload)=>ipcRenderer.invoke('reading:request',action,payload),
  uiStateGet:key=>ipcRenderer.invoke('reading:ui-state-get',key),
  uiStateSet:(key,value)=>ipcRenderer.invoke('reading:ui-state-set',key,value),
  getLanguage:()=>ipcRenderer.invoke('reading:language-get'),
  setLanguage:value=>ipcRenderer.invoke('reading:language-set',value),
  async importFiles(files){
    const entries=[];
    for(const file of files){
      const path=webUtils.getPathForFile(file);
      entries.push(path?{path,name:file.name}:{name:file.name,bytes:new Uint8Array(await file.arrayBuffer())});
    }
    return ipcRenderer.invoke('reading:import-files',entries);
  },
  importWebImage:source=>ipcRenderer.invoke("reading:import-web-image",source),
  mediaUrl:id=>'reading-asset://local/'+id,
  windowAction:action=>ipcRenderer.send('reading:window',action),
  platform:process.platform,
  openCardWindow:id=>ipcRenderer.invoke('reading:card-window',{id}),
  pickCard:options=>ipcRenderer.invoke('reading:pick-card',options),
  cardPickerOptions:()=>ipcRenderer.invoke('reading:picker-options'),
  finishCardSelection:id=>ipcRenderer.invoke('reading:picker-finish',{id}),
  openBrowserWindow:(status,cardId)=>ipcRenderer.invoke('reading:browser-window',{status,cardId}),
  openAddCardWindow:folderId=>ipcRenderer.invoke('reading:add-card-window',{folderId}),
  closeCardWindow:()=>ipcRenderer.send('reading:card-window-close'),
  onCloseRequested:callback=>ipcRenderer.on('reading:close-requested',()=>callback()),
  confirmClose:()=>ipcRenderer.send('reading:close-ready'),
  readEditorCard:(slot,id)=>ipcRenderer.invoke('reading:editor-card',slot,id),
  setEditorCard:(slot,id)=>ipcRenderer.send('reading:editor-active',slot,id),
  onNodeRenamed:callback=>ipcRenderer.on('reading:node-renamed',(_event,id,title)=>callback(id,title)),
  onDirectoryMoved:callback=>ipcRenderer.on('reading:directory-moved',(_event,parentIds)=>callback(parentIds)),
  onNodeRemoved:callback=>ipcRenderer.on('reading:node-removed',(_event,parentId,destinationId)=>callback(parentId,destinationId)),
  onCardSaved:callback=>ipcRenderer.on('reading:card-saved',(_event,input)=>callback(input)),
  onAssetTrashChanged:callback=>{
    const listener=()=>callback();
    ipcRenderer.on('reading:asset-trash-changed',listener);
    return ()=>ipcRenderer.removeListener('reading:asset-trash-changed',listener);
  },
  onStudyChanged:callback=>ipcRenderer.on('reading:study-changed',(_event,settings,relationsChanged)=>callback(settings,relationsChanged)),
  onSyncedContent:callback=>ipcRenderer.on('reading:synced-content',(_event,applied,parentId,nodeId)=>callback(applied,parentId,nodeId)),
  launch:request=>ipcRenderer.invoke('reading:launch',request),
  terminalNew:request=>ipcRenderer.invoke('reading:terminal:new',request),
  terminalInput:(id,data)=>ipcRenderer.send('reading:terminal:input',{id,data}),
  terminalResize:(id,cols,rows)=>ipcRenderer.send('reading:terminal:resize',{id,cols,rows}),
  terminalKill:id=>ipcRenderer.send('reading:terminal:kill',{id}),
  onTerminalData:callback=>ipcRenderer.on('reading:terminal:data',(_event,payload)=>callback(payload as {id:string;data:string})),
  onTerminalExit:callback=>ipcRenderer.on('reading:terminal:exit',(_event,payload)=>callback(payload as {id:string})),
  exportSnapshot:target=>ipcRenderer.invoke('reading:snapshot:export',target),
  importSnapshot:source=>ipcRenderer.invoke('reading:snapshot:import',source),
  syncConfigure:config=>ipcRenderer.invoke('sync:configure',config),
  syncNow:()=>ipcRenderer.invoke('sync:now'),
  syncFullContent:()=>ipcRenderer.invoke('sync:full-content'),
  syncStatus:(light?:boolean)=>ipcRenderer.invoke('sync:status',{light:Boolean(light)}),
  syncTestPeer:address=>ipcRenderer.invoke('sync:test-peer',address),
  syncConflicts:()=>ipcRenderer.invoke('sync:conflicts'),
  syncConflictHistory:()=>ipcRenderer.invoke('sync:conflict-history'),
  syncResolveConflict:(file,choice)=>ipcRenderer.invoke('sync:resolve-conflict',file,choice),
  syncChooseContent:(nodeId,heads,selected)=>ipcRenderer.invoke('sync:choose-content',nodeId,heads,selected),
  syncDiscardContent:nodeId=>ipcRenderer.invoke('sync:discard-content',nodeId),
  syncSettingsConflicts:()=>ipcRenderer.invoke('sync:settings-conflicts'),
  syncResolveSettingsConflict:(key,choice)=>ipcRenderer.invoke('sync:resolve-settings-conflict',key,choice),
  backupStatus:()=>ipcRenderer.invoke('backup:status'),
  backupConfigure:config=>ipcRenderer.invoke('backup:configure',config),
  backupChooseFolder:()=>ipcRenderer.invoke('backup:choose'),
  backupNow:()=>ipcRenderer.invoke('backup:now'),
};
contextBridge.exposeInMainWorld('reading',bridge);
