import {mountHeadingOutline} from './editor-headings';
import {loadContextMenus} from './context-menu-settings';
import {localizeMarkup} from './localize-markup';
import { t } from '../core/i18n';
import type {EditorMode} from './editor';
import { cardDocuments,type AttachmentDocument } from '../core/attachment-document';
import {DirectoryTree} from './tree';
import {mountHScroll} from './tree-hscroll';
import {installScrollbarSizing} from './scrollbar-sizing';
import {bindTreeFilters,bindTreeSearch,updateTreeFilters,updateTreeToggle,type TreeType} from './tree-controls';
import {setIcon,type IconName} from './icons';
import {CardBrowser} from './browser';
import {mountCardTags} from './card-tags';
import {mountCardMenus} from './card-menus';
import {mountSwitcher} from './switcher';
import type {StudyRequest} from '../study/contracts';
import type {TrashRequest,RelationRequest} from '../data/contracts';
import type {DirectoryMoveActions,DirectoryMoveRequest} from '../data/directory-moves';
import {createMemoryTree} from '../features/memory';
import {createZoneTreeAdapter,mountZoneTriage} from '../features/zone-tree';
import {StatisticsDialog} from './statistics';
import {renderStudyCounts} from './study-controls';
import {applyDirectoryButton,mountZoneShell} from './zone-shell';
import {TrashDialog} from './trash';
import {TerminalDialog} from './terminal';
import {PreferencesDialog,type Configuration,type PreferenceTab} from './preferences';
import {DEFAULT_SETTINGS,DEFAULT_SHORTCUTS,type CommandId} from '../core/settings';
import type {ImageOcclusionUndo} from '../core/image-occlusion';
import type {Draft} from './draft';
import {WorkspaceEditor} from './workspace-editor';
import {StudySession,type CardFlags} from './session';
import {createNavigationHistory} from './navigation';
import {readWindowFlags,mountSoloWindow} from './card-window';
import {createAnchorActions} from './anchor-actions';
import {mountSyncIndicator} from './sync-indicator';
import {createAskDialog} from './ask-dialog';
import {mountTreeSplitter} from './tree-splitter';
import {createLinkPicker} from './link-picker';
import {bindAppShortcuts} from './app-shortcuts';
import {bindWindowEvents} from './window-events';
import {positionMenu,showContextMenu,showBrowserTrashContext,type ContextMenuDeps} from './context-menu';
import {chooseMoveFolder,openMovePicker,openSelectionMenu,type MovePickerDeps} from './move-picker';
import {clearBreadcrumbs,renderBreadcrumbs as renderBreadcrumbsView,selectSource as selectSourceView,refreshAnchors as refreshAnchorsView,type WorkspaceViewDeps} from './workspace-view';
import {createSelectionDragHandler} from './selection-drag';
import {applyCustomCss,applyViewsFontSize,bindFilterPopoverBackdrop,flashCardNotice,renderCardStateBadge} from './workspace-chrome';
import {newNode as newNodeAction,createTopicInDefaultFolder as createTopicInDefaultFolderAction,saveName as saveNameAction,recordCreation as recordCreationAction,type NodeActionsDeps} from './node-actions';
import {createCardCreators} from './card-creation';
import {createNodeOperations} from './node-operations';
import {createUndoStack,type UndoEntry,type TextAnchorEdit} from './undo-stack';
import type { ActionName, Anchor,BridgeRequest,HighlightKey,HighlightVisibility,Material,NodeKind,TreeNode,FolderCounts,OpenedCard,MemoryBranch } from '../core/model';
import {registerFeatures} from '../features';

localizeMarkup();

for(const problem of registerFeatures())console.error('[features]',problem);
const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const request:BridgeRequest=(action:ActionName,payload?:unknown)=>window.reading.request(action,payload);
const studyRequest:StudyRequest=request;
const trashRequest:TrashRequest=request;
const directoryMove:DirectoryMoveRequest=request;
const relationRequest:RelationRequest=request;
const statistics=new StatisticsDialog(request,change=>{
  recordUndo({run:async applied=>{
    await save();
    await studyRequest('setPrerequisite',{...change,mode:change.expected,expected:change.mode});
    applied();
    await refreshPrerequisiteQueues();
  }});
  void enqueue(refreshPrerequisiteQueues);
});
const trash=new TrashDialog(trashRequest,request,(id,parentId)=>void enqueue(async()=>{
  await refreshAnchors();
  await tree.refresh([null,parentId,id]);
  if(session.study){await session.refreshSnapshot();await session.present();}
  await refreshRelations();await refreshCounts();
  if(browser.visible)void browser.refresh();
}));
function shortcutKey(id:CommandId):string{try{return configuration?.shortcuts?.[id]||'';}catch{return '';}}
function shortcutTitle(label:string,id:CommandId):string{const key=shortcutKey(id),text=t(label);return key?t('{0}（快捷键 {1}）',text,key):text;}

function applyCardBadge():void{
  const id=workspaceEditor.current?.note.id;
  renderCardStateBadge(workspaceEditor.current,id?cardFlags.get(id):undefined);
}
const cardFlags=new Map<string,CardFlags>();

const patchCardFlags=(id:string,patch:CardFlags)=>cardFlags.set(id,{...(cardFlags.get(id)||{}),...patch});
const clearCardFlags=(id:string)=>{cardFlags.delete(id);};

const anchorCache=new Map<string,Anchor[]>();

const terminal=new TerminalDialog();
async function openCardInfo(id:string){try{await enqueue(save);await statistics.openCard(id);}catch(error){message((error as Error).message);}}
async function openStatistics(folderId?:string){
  try{
    await enqueue(save);
    if(windowFlags.mode==='main')await statistics.openReading(folderId);
    else await statistics.openOverview(folderId);
  }catch(error){message((error as Error).message);}
}
const workspaceEditor=new WorkspaceEditor($('workspace'),{
  request,
  onSaved:()=>{void refreshAnchors();},
  onAutosave:()=>{void enqueue(async()=>{await save();await refreshCounts();});},
  onChange:recordTextChange,
  onStructureChange:()=>outline.refresh(),
  onNavigate:target=>{void enqueue(()=>open(target));},
  onNavigateChoice:(ids,at,types)=>{void showLinkPicker(ids,at,types);},
  onInsertMenu:(event,attachment,fileLink)=>cardMenus.showEditorInsertMenu(event,attachment,fileLink),
  onAnchorContext:(event,ids,section)=>anchorActions.showAnchorMenu(event,ids,section),
  onSelectionContext:(event,section,from,to)=>void anchorActions.showSelectionAnchorMenu(event,section,from,to),
  onSelectionDrag:createSelectionDragHandler({
    onlyRelated:()=>windowFlags.mode==='system',
    request,enqueue,save:()=>save(),
    currentDraft:()=>workspaceEditor.current,
    previewDrop:(point,onlyRelated)=>relationsPanel.previewTextSelectionDrop(point,onlyRelated),
    dropAt:(x,y,onlyRelated)=>relationsPanel.dropTextSelectionAt(x,y,onlyRelated),
    recordUndo:entry=>recordUndo(entry),
    refreshAfterLink:branch=>refreshAfterLink(branch),
    refreshAnchors:()=>refreshAnchors(),
  }),
  onImageContext:(draft,section,event,image)=>cardMenus.showWorkspaceAttachmentMenu(draft,section,event,image),
  onAttachments:files=>window.reading.importFiles(files),
  onError:message,
});
const outline=mountHeadingOutline(()=>workspaceEditor.editors);
const save=workspaceEditor.save;
const focusedTableCell=()=> $('workspace').querySelector<HTMLElement>('.md-cell-input:focus');
const commitFocusedTableCell=()=>focusedTableCell()?.blur();
let queue=Promise.resolve();
let fontSize=16;
let configuration:Configuration={settings:{...DEFAULT_SETTINGS},shortcuts:{...DEFAULT_SHORTCUTS},algorithm:''};
let activeFolderId:string|null=null;
let editorMode:EditorMode='live';
const editorModeButton=$<HTMLButtonElement>('editor-mode');
const editorModes={
  live:{label:'实时编辑',next:'source'},
  source:{label:'源码模式',next:'reading'},
  reading:{label:'浏览模式',next:'live'},
} as const;
function setEditorMode(mode:EditorMode){
  commitFocusedTableCell();
  editorMode=mode;
  editorModeButton.textContent=t(editorModes[mode].label);
  workspaceEditor.editors?.question.setMode(mode);
  workspaceEditor.editors?.answer?.setMode(mode);
  const menuItem=document.getElementById('menu-editor-mode');
  if(menuItem)menuItem.textContent=t(editorModes[mode].label);
}
editorModeButton.onclick=()=>setEditorMode(editorModes[editorMode].next);

function applyCompactStudyTools(){
  const narrow=innerWidth<1200;
  document.body.classList.toggle('compact-study-tools',narrow);
  for(const id of ['menu-editor-mode','menu-priority'] as const){
    const item=document.getElementById(id) as HTMLButtonElement|null;
    if(item)item.hidden=!narrow;
  }
}
window.addEventListener('resize',applyCompactStudyTools);
applyCompactStudyTools();

$<HTMLButtonElement>('menu-editor-mode')?.addEventListener('click',()=>{hideStudyMenu();setEditorMode(editorModes[editorMode].next);});
$<HTMLButtonElement>('menu-priority')?.addEventListener('click',()=>{hideStudyMenu();$('study-priority').click();});
let directoryCollapsed=false;
let browserOrigin:string|null=null;

const windowFlags=readWindowFlags(location.search);
const soloCard=windowFlags.cardId;
const soloBrowser=windowFlags.mode==='browser';
const soloWindow=windowFlags.isSolo;
let pinnedReturnCardId:string|null=null;
let activeReviewDeckId:string|undefined;
let directoryTypes:TreeType[]=['topic','material','cloze'];
let highlights:HighlightVisibility={extract:true,cloze:true,topic:true,related:true,prerequisite:true};

const session=new StudySession({
  request,enqueue,save,open,refreshCounts,emptyWorkspace,message,hideStudyMenu,applyCardBadge,scrollEditorTo,
  onPresentationChange:outline.refresh,
  recordUndo:entry=>recordUndo(entry),
  canUndo:()=>undoStack.size()>0,
  shortcutKey,shortcutTitle,
  settings:()=>configuration.settings,
  current:()=>workspaceEditor.current,
  opensReviewZone:windowFlags.mode==='main',
  systemZone:windowFlags.mode==='system',
  pinnedReturnCard:()=>windowFlags.mode==='main'?pinnedReturnCardId:null,
  clearPinnedReturnCard:()=>{pinnedReturnCardId=null;session.renderControls();},
  editors:()=>workspaceEditor.editors,
  highlights:()=>highlights,
  browser:()=>browser,
  tree:()=>tree,
  patchCardFlags,
  clearCardFlags,
  flashCardNotice,
  currentReadingPosition,
  readingPosition:id=>openedReadingPosition?.id===id?openedReadingPosition.position:0,
  editorMode:()=>editorMode,
  setEditorMode,
});

for(const [id,name] of Object.entries({'toggle-directory':'panel-right-close','return-todo':'corner-up-left','toggle-review':windowFlags.mode==='main'?'graduation-cap':'play','toggle-reading':'book-open','open-system':'layers','open-browser':'panels-top-left','new-window':'copy','open-add-card':'square-plus','open-shortcuts':'keyboard','open-settings':'settings','toggle-outline':'outline',minimize:'minus',maximize:'maximize-2',close:'x'}))setIcon($(id),name as IconName);

for(const button of document.querySelectorAll<HTMLElement>('button,summary'))button.tabIndex=-1;
document.addEventListener('focusin',event=>{
  const target=event.target as HTMLElement|null;
  if(target?.matches('button,summary')){target.tabIndex=-1;target.blur();}
});
document.addEventListener('mousedown',event=>{
  const target=event.target as HTMLElement|null;

  if(target&&target.closest('button,summary')&&!target.closest('#tree .tree-row'))event.preventDefault();
},true);
let noticeTimer:ReturnType<typeof setTimeout>|undefined;

function message(text:string):void{$('notice').textContent=text;$('notice').hidden=!text;
  if(noticeTimer)clearTimeout(noticeTimer);
  if(text)noticeTimer=setTimeout(()=>{$('notice').hidden=true;$('notice').textContent='';},3500);}
window.reading.onStorageError(message);
function enqueue(action:()=>Promise<void>):Promise<void>{
  queue=queue.then(action).catch(error=>message(error.message||String(error)));
  return queue;
}
const undoStack=createUndoStack();
const recordUndo=(entry:UndoEntry)=>undoStack.push(entry);
function undoLatest(){
  void enqueue(async()=>{
    const entry=undoStack.latest();
    if(!entry)return;
    const workspace=$('editor-stack');
    const focused=focusedEditor(),focusId=workspaceEditor.current?.note.id;
    const currentEditors=entry.text?.id===focusId?workspaceEditor.editors:null;
    if(currentEditors){
      currentEditors.question.setUndoPending(true);
      currentEditors.answer?.setUndoPending(true);
    }else workspace.inert=true;
    try{
      await entry.run(()=>undoStack.remove(entry));
    }catch(error){
      undoStack.remove(entry);
      throw error;
    }finally{
      if(currentEditors){
        currentEditors.question.setUndoPending(false);
        currentEditors.answer?.setUndoPending(false);
      }else workspace.inert=false;
      if(focused&&focusId===workspaceEditor.current?.note.id&&currentEditors!==workspaceEditor.editors)workspaceEditor.editors?.[focused.section]?.view.focus();
      session.renderControls();
    }
  });
}
function recordTextChange(draft:Draft,section:'question'|'answer',value:string,typing:boolean,composition?:string,anchors:TextAnchorEdit[]=[]):void{
  const previous=section==='answer'?draft.answer:draft.content;
  const now=Date.now();
  if(!typing||!undoStack.coalesceText({id:draft.note.id,section,previous,value,now,composition,anchors})){
    const beforeDocument=section==='answer'?draft.documents.answer:draft.documents.content;
    const text={id:draft.note.id,section,before:previous,beforeDocument,after:value,composition,anchors,typedAt:typing?now:0};
    recordUndo({text,run:async applied=>{
      await save();
      const note=await request<Material|null>('get',{id:text.id});
      const key=text.section==='answer'?'answer':'content';
      if(!note||note[key]!==text.after||browser.hasUnsavedEdit(note.id,note.content,note.answer))
        throw Error(t('正文已变化，无法撤销这次编辑。'));
      const documents={...cardDocuments(note.content,note.answer,note.documents),[key]:text.beforeDocument};
      const {revision}=await request<{revision:number}>('save',{id:note.id,revision:note.revision,
        content:documents.content.text,answer:documents.answer.text,documents,
        anchors:text.anchors.map(anchor=>({...anchor,section:text.section}))});
      applied();
      const editor=workspaceEditor.editors?.[text.section];
      if(workspaceEditor.current?.note.id===note.id&&editor){
        const content=key==='content'?text.before:note.content,answer=key==='answer'?text.before:note.answer;
        workspaceEditor.current.note={...note,revision,content,answer,documents};
        workspaceEditor.current.content=workspaceEditor.current.savedContent=content;
        workspaceEditor.current.answer=workspaceEditor.current.savedAnswer=answer;
        workspaceEditor.current.documents=documents;
        editor.restoreDocument(text.beforeDocument);
        await refreshAnchors();
        session.applyPresentation();
      }else{
        workspaceEditor.forgetDraft(note.id);
        if(workspaceEditor.current?.note.id===note.id)await open(note.id,undefined,true,'preserve');
      }
      await browser.reloadEdit(note.id);
      if(browser.visible)void browser.refresh();
      await refreshCounts();
    }});
  }
}

const navHistory=createNavigationHistory(200);

let openedReadingPosition:{id:string;position:number}|null=null;

let returnCardId:string|null=null;
const returnCardButton=(()=>{
  const host=document.createElement('div');host.id='return-default-card';host.hidden=true;
  const button=document.createElement('button');button.type='button';button.className='study-action primary';
  button.onclick=()=>{const id=returnCardId;setReturnCard(null);if(id)void open(id);};
  host.append(button);document.body.append(host);
  return {host,button};
})();
function setReturnCard(id:string|null){
  returnCardId=id;
  returnCardButton.button.textContent=t('返回默认卡片');
  returnCardButton.host.hidden=!id;
}
let openingCards=0,workspaceWasInert=false;
async function open(id:string,source?:Anchor,force=false,treeScroll:'center'|'preserve'|'selected'='center'):Promise<void>{

  if(returnCardId&&id===returnCardId)setReturnCard(null);
  if(workspaceEditor.current?.note.id===id&&!force){
    await save();
    if(session.editing&&session.study?.item?.id!==id)session.editing=false;
    if(treeScroll==='preserve')tree.selectNode(id);
    else if(treeScroll==='center'&&tree.selectedNode()?.id!==id)await tree.reveal(id);
    browser.markActive(id,workspaceEditor.current.note.folderId);
    zoneTriage?.syncCard(id);
    if(source)selectSource(source);

    relationsPanel.focusCard(id,false);
    return;
  }
  const workspace=$('workspace');
  if(openingCards++===0)workspaceWasInert=workspace.inert;
  workspace.inert=true;
  try{
    await save();
    const opened=await window.reading.readEditorCard('workspace',id);
    if(opened?.note&&opened.note.kind!=='folder')await mountEditor(opened,source,treeScroll);
  }catch(error){
    if(treeScroll==='selected'&&workspaceEditor.current&&tree.selectedNode()?.id===id)tree.selectNode(workspaceEditor.current.note.id);
    throw error;
  }finally{
    if(--openingCards===0)workspace.inert=workspaceWasInert;
    window.reading.setEditorCard('workspace',workspaceEditor.current?.note.id??null);
  }
}
function effectiveHighlights(raw:HighlightVisibility):HighlightVisibility{
  if(windowFlags.mode==='system'){
    return {extract:false,cloze:false,topic:false,prerequisite:false,related:Boolean(raw.related)};
  }
  return raw;
}
function toggleHighlightKey(key:'all'|HighlightKey):void{
  if(!workspaceEditor.current)return;
  if(windowFlags.mode==='system'){
    highlights={...highlights,related:!highlights.related};
  }else if(key==='all'){
    const value=!Object.values(highlights).every(Boolean);
    highlights={extract:value,cloze:value,topic:value,related:value,prerequisite:value};
  }else{
    highlights={...highlights,[key]:!highlights[key]};
  }
  const visible=effectiveHighlights(highlights);
  workspaceEditor.editors?.question.setHighlights(visible);
  workspaceEditor.editors?.answer?.setHighlights(visible);
  session.renderControls();
  void request('settingSet',{key:'highlights:'+workspaceEditor.current.note.id,value:highlights});
}
async function mountEditor(opened:OpenedCard,source:Anchor|undefined,treeScroll:'center'|'preserve'|'selected'):Promise<void>{
  const note=opened.note;
  const {id}=note;
  const previousId=workspaceEditor.current?.note.id;
  const {anchors,highlights:nextHighlights}=workspaceEditor.mount(opened,{
    mode:editorMode,audioAutoplay:!!configuration.settings.audioAutoplay,
    presentation:draft=>session.presentationFor(draft),
    effectiveHighlights,
  });
  outline.refresh();
  anchorActions.cancelReselection();
  navHistory.record(id,previousId);
  if(treeScroll!=='selected'||tree.selectedNode()?.id===id)activeFolderId=note.folderId;
  openedReadingPosition={id,position:Number(opened.flags?.readingPosition||0)};
  if(session.editing&&session.study?.item?.id!==id)session.editing=false;
  if(opened.flags)cardFlags.set(id,opened.flags as CardFlags);
  anchorCache.set(id,anchors);
  highlights=nextHighlights;
  applyCardBadge();
  await renderBreadcrumbs(note);

  void refreshRelations();
  if(treeScroll==='preserve')tree.selectNode(id);
  else if(treeScroll==='center')await tree.reveal(id);
  browser.markActive(note.id,note.folderId);
  zoneTriage?.syncCard(note.id);
  session.applyPresentation();
  message('');
  if(source)selectSource(source);
  cardTags.refreshIfOpen();
}
const workspaceViewDeps:WorkspaceViewDeps={
  request,enqueue,open,
  tree:{reveal:id=>tree.reveal(id)},
  setActiveFolder:id=>{
    if(zone==='review')activeReviewDeckId=id??undefined;
    else if(!zone)activeFolderId=id;
  },
  currentDraft:()=>workspaceEditor.current,
  editors:()=>workspaceEditor.editors,
  cacheAnchors:(id,anchors)=>{anchorCache.set(id,anchors);},
  plain:()=>windowFlags.mode==='card',
  pathFor:windowFlags.mode==='review'||windowFlags.mode==='system'
    ?(id=>request<TreeNode[]>('zonePath',{zone:windowFlags.mode as 'review'|'system',id}))
    :undefined,
};
const renderBreadcrumbs=(note:Material)=>renderBreadcrumbsView(workspaceViewDeps,note);
const selectSource=(source:Anchor)=>selectSourceView(workspaceViewDeps.editors,source);
const refreshAnchors=()=>refreshAnchorsView(workspaceViewDeps);

const cardTags=mountCardTags({request,enqueue,recordUndo,currentCardId:()=>{const note=workspaceEditor.current?.note;return note&&note.kind!=='folder'?note.id:null;},flags:id=>cardFlags.get(id)});

const {createExcerpt,createParentAbove,directChildParent}=createCardCreators({
  request,directoryMove,trashRequest,enqueue,save,
  open:id=>open(id),
  message,
  currentDraft:()=>workspaceEditor.current,
  focusQuestionEditor:()=>{workspaceEditor.editors?.question.view.focus();},
  forgetDraft:id=>{workspaceEditor.forgetDraft(id);},
  selectedTreeNode:()=>tree.selectedNode(),
  refreshTree:(ids,extra)=>tree.refresh(ids,extra??undefined),
  revealTree:id=>tree.reveal(id),
  recordCreation:node=>recordCreation(node),
  recordUndo:entry=>recordUndo(entry),
  renderBreadcrumbs,
  refreshAnchors,
  refreshRelations,
  refreshCounts,
});
const ask=createAskDialog($);
const nodeActionsDeps:NodeActionsDeps={
  ask,request,enqueue,save,open,breadcrumbs:renderBreadcrumbs,emptyWorkspace,
  tree:{refresh:(ids,extra)=>tree.refresh(ids,extra),reveal:id=>tree.reveal(id),update:node=>tree.update(node)},
  browser:{
    get visible(){return browser.visible;},
    close:()=>browser.close(),
    refresh:()=>browser.refresh(),
    showCreated:id=>browser.showCreated(id),
  },
  session,
  currentCardId:()=>workspaceEditor.current?.note.id??null,
  currentNote:()=>workspaceEditor.current?.note??null,
  focusEditor:()=>workspaceEditor.editors?.question.focus(),
  getDraft:id=>workspaceEditor.getDraft(id),
  forgetDraft:id=>{workspaceEditor.forgetDraft(id);},
  recordUndo:entry=>recordUndo(entry),
  refreshAnchors,refreshRelations,refreshCounts,
  activeFolderId:()=>activeFolderId,
  setActiveFolder:id=>{activeFolderId=id;},
};
const newNode=(kind:'folder'|'topic'|'material'|'cloze',parentId:string|null,content?:string|AttachmentDocument,
  anchor?:{from:number;to:number;section:'question'|'answer';revision:number},options?:{jump?:boolean;wrapId?:string;stayInBrowser?:boolean})=>
  newNodeAction(nodeActionsDeps,kind,parentId,content,anchor,options);
const saveName=(node:TreeNode,title:string)=>saveNameAction(nodeActionsDeps,node,title);
const recordCreation=(node:TreeNode)=>recordCreationAction(nodeActionsDeps,node);

async function rename(node:TreeNode):Promise<void>{

  if(!focusedEditor()){
    const destination=tree.host.getClientRects().length?tree.host:$('editor-stack');
    destination.focus({preventScroll:true});
  }
  const title=await ask(t('修改显示名'),node.title);
  if(!title)return;
  await saveName(node,title);
}
const {
  loadLaunch,launchCurrent,setLaunch,moveNode,moveGroup,moveAsParent,refreshAfterDirectoryRemoval,remove,
}=createNodeOperations({
  request,directoryMove,trashRequest,studyRequest,enqueue,save,open,ask,message,
  confirmDelete:()=>!!configuration.settings.confirmDelete,
  currentDraft:()=>workspaceEditor.current,
  clearWorkspace:()=>{workspaceEditor.clear();},
  emptyWorkspace,
  forgetDraft:id=>{workspaceEditor.forgetDraft(id);},
  activeFolderId:()=>activeFolderId,
  setActiveFolderId:id=>{activeFolderId=id;},
  renderBreadcrumbs,
  recordUndo:entry=>recordUndo(entry),
  refreshAnchors,
  refreshRelations,
  refreshCounts,
  session,
  tree:{
    get nodes(){return tree.nodes;},
    refresh:(ids,extra)=>tree.refresh(ids,extra??undefined),
    reveal:id=>tree.reveal(id),
    selectMany:ids=>tree.selectMany(ids),
  },
  browser:{
    get visible(){return browser.visible;},
    refresh:()=>browser.refresh(),
  },
});
const movePickerDeps:MovePickerDeps={
  request,enqueue,save,message,ask,
  tree:{selectedForMove:node=>tree.selectedForMove(node),refresh:ids=>tree.refresh(ids)},
  moveNode,
  moveGroup:(ids,parentId,peerId,includeFolders)=>moveGroup(ids,parentId,peerId,includeFolders),
  recordUndo:entry=>recordUndo(entry),
  recordCreation,
  refreshAnchors,
  refreshRelations,
  refreshCounts,
  forgetDraft:id=>{workspaceEditor.forgetDraft(id);},
  refreshAfterDirectoryRemoval,
  browser:{
    get visible(){return browser.visible;},
    refresh:()=>browser.refresh(),
  },
  confirmDelete:()=>!!configuration.settings.confirmDelete,
};
const showMovePicker=(node:TreeNode)=>openMovePicker(movePickerDeps,node);
const showSelectionMenu=(nodes:TreeNode[],event:MouseEvent)=>openSelectionMenu(movePickerDeps,nodes,event);

const createTopicInDefaultFolder=(content?:string|AttachmentDocument)=>createTopicInDefaultFolderAction(nodeActionsDeps,content);

const anchorActions=createAnchorActions({
  request,enqueue,save,recordUndo,
  open:(id,source,force)=>open(id,source,force,'preserve'),
  current:()=>workspaceEditor.current,
  editorFor:section=>workspaceEditor.editors?.[section]??null,
  forgetDraft:id=>workspaceEditor.forgetDraft(id),
  refreshAnchors,refreshRelations,refreshCounts,
  browser:{visible:()=>browser.visible,hasUnsavedEdit:(id,content,answer)=>browser.hasUnsavedEdit(id,content,answer),
    reloadEdit:id=>browser.reloadEdit(id),refresh:()=>browser.refresh()},

  isDirected:id=>{
    const draft=workspaceEditor.current;
    return !!draft&&(anchorCache.get(draft.note.id)??[]).some(anchor=>anchor.highlight==='related'&&anchor.nodeId===id);
  },
  pickRelatedCard:pickDirectedRelatedCard,
  pickDirectCard:(draft,section,from,to,role)=>pickDirectCard(draft.note.id,role,{draft,section,from,to}),
  placeDirectCard:(id,targetId,zone)=>applyDirectPlacement({ids:[id],targetId,zone}),
  pickPrerequisite:pickHighlightedPrerequisite,
  focusInMemoryTree:id=>relationsPanel.focusCard(id),
  memoryFocus:()=>relationsPanel.focusedCardId(),
  refreshMemory:()=>refreshAfterLink('memory'),
  systemZone:()=>windowFlags.mode==='system',
});

async function refreshOcclusionViews(sourceId:string,undo:ImageOcclusionUndo,undone=false):Promise<void>{
  const changed=new Set([...undo.created,...undo.changes.map(change=>change.id)]);
  for(const id of changed)workspaceEditor.forgetDraft(id);
  const id=workspaceEditor.current?.note.id;
  if(id&&changed.has(id)){
    const next=undone&&undo.created.includes(id)?sourceId:id;
    await open(next,undefined,true,'preserve');
  }
  const source=await request<Material|null>('get',{id:sourceId});
  await tree.refresh([source?.parentId??null,sourceId]);
  if(browser.visible){
    for(const id of changed)await browser.reloadEdit(id);
    void browser.refresh();
  }
  await refreshPrerequisiteQueues();
}

async function refreshAfterLink(kind:'memory'|'related'){
  if(kind==='memory')await refreshPrerequisiteQueues();
  await refreshRelations();

  await refreshAnchors();
}
type DirectPlacement=DirectoryMoveActions['placeDirectCards']['input'];
async function applyDirectPlacement(input:DirectPlacement):Promise<boolean>{
  const change=await directoryMove('placeDirectCards',input);
  if(!change.undo)return false;
  const refresh=async(parents:Array<string|null>)=>{
    if(windowFlags.mode==='review'||windowFlags.mode==='system')await refreshZoneTree();
    else await tree.refresh(parents);
    const draft=workspaceEditor.current;
    if(draft){
      const live=await request<Material|null>('get',{id:draft.note.id});
      if(live){
        draft.note=live;
        activeFolderId=live.folderId;
        await renderBreadcrumbs(live);
      }
    }
    await refreshAfterLink('memory');
    if(browser.visible)void browser.refresh();
  };
  const undo=change.undo;
  recordUndo({run:async complete=>{
    await save();
    const change=await directoryMove('undoDirectCards',undo);
    complete();
    await refresh(change.affectedParents);
  }});
  await refresh(change.affectedParents);
  return true;
}
function pickDirectCard(targetId:string,zone:DirectPlacement['zone'],
  selection?:{draft:Draft;section:'question'|'answer';from:number;to:number}):void{
  const selectedText=selection&&(selection.section==='answer'?selection.draft.answer:selection.draft.content);
  void window.reading.pickCard({sourceId:targetId,kind:'related',scope:'all'}).then(id=>{
    if(!id)return;
    return enqueue(async()=>{
      if(selection&&workspaceEditor.current!==selection.draft)return;
      await save();
      const input:DirectPlacement={ids:[id],targetId,zone};
      if(selection){
        const {draft,section,from,to}=selection;
        if((section==='answer'?draft.answer:draft.content)!==selectedText)
          throw Error(t('来源正文已改变，请重新选择。'));
        input.anchor={section,from,to,sourceRevision:draft.note.revision};
      }
      await applyDirectPlacement(input);
    });
  }).catch(error=>void enqueue(async()=>{throw error;}));
}
async function relateMemoryCards(ids:string[],targetId:string,zone:'parent'|'sibling'|'child',branch:MemoryBranch):Promise<boolean>{
  let applied=false;
  await enqueue(async()=>{
    try{
      if(branch==='memory'){
        await save();
        applied=await applyDirectPlacement({ids,targetId,zone});
        return;
      }
      if(branch==='related'){
        for(const id of ids)await relationRequest('addRelatedCard',{id:targetId,targetId:id,relation:zone});
      }else{
        if(zone==='sibling')return;
        await relationRequest('addMemoryPrerequisites',{id:targetId,targetIds:ids,role:zone});
      }
      applied=true;
      await refreshAfterLink('memory');
    }catch(cause){
      const error=cause instanceof Error?cause.message:String(cause);
      message(error.replace(/^Error invoking remote method 'reading:request': Error: /,''));
    }
  });
  return applied;
}
const memoryTreeHost=$<HTMLDetailsElement>('card-relations');
const memoryTreeHome=memoryTreeHost.parentElement;
const relationsPanel=createMemoryTree(memoryTreeHost,{
  relate:relateMemoryCards,
  open:id=>cardMenus.openMemoryCard(id),
  context:(item,selected,event)=>cardMenus.relationContext(item,selected,event,browser.visible?browser.reviewMemoryCardId():undefined,relationsPanel.hasDirectParent()),
  error:message,
});

function pickDirectedRelatedCard(draft:Draft,section:'question'|'answer',from:number,to:number,
  relation:'parent'|'sibling'|'child'):void{
  relationsPanel.openPicker(draft.note.id,'related',targetId=>{
    void enqueue(async()=>{
      if(workspaceEditor.current!==draft)return;
      await save();
      await request('setDirectedHighlight',{sourceId:draft.note.id,targetId,from,to,section,revision:draft.note.revision,relation});
      await refreshAfterLink('memory');
    });
  });
}
function pickHighlightedPrerequisite(draft:Draft,section:'question'|'answer',from:number,to:number,role:'parent'|'child'):void{
  const text=section==='answer'?draft.answer:draft.content;
  relationsPanel.openPicker(draft.note.id,'memory',targetId=>{
    void enqueue(async()=>{
      if(workspaceEditor.current!==draft)return;
      await save();
      if((section==='answer'?draft.answer:draft.content)!==text)throw Error(t('来源正文已改变，请重新选择。'));
      await request('setDirectedHighlight',{sourceId:draft.note.id,targetId,from,to,section,
        revision:draft.note.revision,prerequisite:role});
      await refreshAfterLink('memory');
    });
  });
}
function refreshRelations():Promise<void>{
  const id=browser.visible?browser.reviewMemoryCardId()
    :!soloCard&&workspaceEditor.current!==null&&workspaceEditor.current.note.kind!=='folder'?workspaceEditor.current.note.id:null;
  return relationsPanel.show(id);
}
const contextMenuDeps:ContextMenuDeps={
  currentCardId:()=>workspaceEditor.current?.note.id??null,
  session,
  tree:{selectedForMove:node=>tree.selectedForMove(node)},

  focusInTree:soloCard?null:{
    label:windowFlags.mode==='review'?t('在复习树中聚焦'):windowFlags.mode==='system'?t('在体系树中聚焦'):t('在待办树中聚焦'),
    run:async id=>{await tree.reveal(id);await open(id);},
  },
  treeRefresh:parentId=>tree.refresh([parentId]),
  browser:{
    get visible(){return browser.visible;},
    refresh:()=>browser.refresh(),
    hasConflict:id=>browser.hasConflict(id),
    openConflict:id=>browser.openConflict(id),
  },
  showSelectionMenu:(nodes,event)=>showSelectionMenu(nodes,event),
  showMovePicker:node=>void showMovePicker(node),
  setActiveFolder:id=>{activeFolderId=id;},
  newNode,
  rename:node=>rename(node),
  openStatistics,
  openDeckSettings,
  openCardInfo,
  prerequisiteItems:id=>cardMenus.prerequisiteItems(id),
  createRelated:(id,relation)=>cardMenus.createRelated(id,relation),
  convertToRelated:id=>cardMenus.convertToRelated(id),
  launchCurrent,
  setLaunch,
  loadLaunch,
  openTerminal:cwd=>terminal.open(cwd),
  remove,
  ask,
  request,studyRequest,enqueue,save,message,recordUndo,
  refreshCounts,refreshAnchors,refreshRelations,
  open,
  patchCardFlags,
  applyCardBadge,
};
const context=(node:TreeNode|null,event:MouseEvent,inBrowser=false,extra:Array<[string,()=>void]> = []):void=>
  showContextMenu(contextMenuDeps,node,event,inBrowser,extra);
const browserTrashContext=(row:{id:string;kind:NodeKind;deletedAt:string|null},event:MouseEvent):void=>
  showBrowserTrashContext(contextMenuDeps,row,event);
const directoryPane=$<HTMLDetailsElement>('directory-tree-pane');
const directoryToggle=$<HTMLButtonElement>('directory-toggle-all');
const zone=windowFlags.mode==='review'||windowFlags.mode==='system'?windowFlags.mode:null;
const zoneTriage=zone?mountZoneTriage(zone,$('zone-triage-bar'),{
  request,enqueue,ask,save,message,recordUndo,
  open:id=>open(id,undefined,false,'center'),
  changed:async id=>{
    await refreshZoneTree();
    if(id)await tree.reveal(id);
    await refreshStudyView(false);
  },
  beforeStart:async()=>{
    if(session.study)await session.stop();
  },
}):null;
const zoneTree=zone?createZoneTreeAdapter(zone,{
  request,enqueue,ask,positionMenu,openCardInfo,recordUndo,
  confirmDelete:()=>configuration.settings.confirmZoneDelete!==false,
  disableConfirmDelete:async()=>{
    configuration=await studyRequest('configSave',{settings:{...configuration.settings,confirmZoneDelete:false},shortcuts:configuration.shortcuts});
    applyConfiguration();
  },
  openDeckSettings:node=>openDeckSettings(node.id,node),
  openDeckStatistics:node=>openStatistics(node.id),
  renameCard:node=>rename(node),
  removeCard:async node=>{await remove(node,'branch');await enqueue(async()=>{await zoneTriage?.refreshQueue();});},
  focusTodoCard:async id=>{await save();await window.reading.focusTodoCard(id);},
  focusSystemCard:async id=>{await save();await window.reading.openSystemWindow(id);},
  startTriage:zoneTriage?node=>zoneTriage.start(node):undefined,
  pick:(folders,excluded,root,move)=>chooseMoveFolder(movePickerDeps,id=>move(id||null),{folders,excluded,root}),
  changed:async id=>{
    await refreshZoneTree();
    if(id)await tree.reveal(id);
    await refreshStudyView(false);
  },
}):null;
function renameTreeNode(node:TreeNode){
  if(zoneTree&&node.kind==='folder')zoneTree.rename(node);
  else void rename(node);
}
const tree=new DirectoryTree($('tree'),{
  select:node=>void enqueue(async()=>{
    if(node.kind==='folder'){
      if(tree.selectedNode()?.id!==node.id)return;
      if(zoneTree){
        if(zone==='review')activeReviewDeckId=node.id;
        return;
      }
      activeFolderId=node.id;
      if(browser.visible)browser.filterFolder(node.id);
    }else await open(node.id,undefined,false,'selected');
  }),
  context:(node,event)=>{
    if(zoneTree)zoneTree.context(node,node?tree.selectedForMove(node):[],event);
    else context(node,event);
  },
  rename:renameTreeNode,
  move:(nodes,parentId,peerId,allowCardParent,afterPeer)=>void enqueue(()=>zoneTree
    ?zoneTree.move(nodes,parentId,peerId,afterPeer)
    :moveGroup(nodes.map(node=>node.id),parentId,peerId,true,allowCardParent,afterPeer)),
  moveAsParent:(nodes,target)=>zoneTree?zoneTree.moveAsParent(nodes,target):moveAsParent(nodes,target),
  deselect:()=>{if(zone)activeReviewDeckId=undefined;else activeFolderId=null;},
  previewOutside:drag=>relationsPanel.previewDirectoryDrop(drag),
  dropOutside:(ids,x,y)=>relationsPanel.dropFromDirectory(ids,x,y),
},directoryToggle,zoneTree?{request:zoneTree.request,pinnedRootId:zoneTree.pinnedRootId,allowCardNesting:zone!=='review'}:{});
tree.setCountsMode(zoneTree?.countsMode??'reading');
if(zoneTree){
  $('directory-tree-title').textContent=zoneTree.title;
  document.querySelector<HTMLElement>('[popovertarget="directory-filters"]')!.hidden=true;
}
async function refreshZoneTree(){
  await tree.refreshOpenBranches();
  if(activeReviewDeckId&&zoneTree){
    const path=await zoneTree.request<TreeNode[]>('directoryPath',{id:activeReviewDeckId});
    if(!path.length)activeReviewDeckId=undefined;
  }
  await zoneTriage?.refreshContainers();
  const current=workspaceEditor.current;
  if(current)await renderBreadcrumbs(current.note);
}
$('directory-heading-space').onclick=event=>{
  event.preventDefault();
  tree.clearSelection();
};
directoryToggle.onclick=event=>{
  event.preventDefault();
  const expand=!directoryPane.open||!tree.hasExpandedBranches();
  directoryToggle.disabled=true;
  void enqueue(async()=>{
    try{
      if(expand){directoryPane.open=true;await tree.expandAll();}
      else tree.collapseAll();
    }finally{directoryToggle.disabled=false;}
  });
};
directoryPane.addEventListener('toggle',()=>updateTreeToggle(directoryToggle,directoryPane.open&&tree.hasExpandedBranches()));

for(const button of document.querySelectorAll<HTMLElement>('.tree-search-button'))setIcon(button,'search');
const searchTreeCards=(query:string)=>request<TreeNode[]>('search',{query});
const openTreeSearchResult=(id:string)=>void enqueue(()=>open(id));
bindTreeSearch($('directory-search'),zoneTree?.search??searchTreeCards,openTreeSearchResult,message);
bindTreeSearch($('memory-search'),searchTreeCards,id=>soloBrowser?cardMenus.openMemoryCard(id):openTreeSearchResult(id),message);

const directoryPanel=$('directory-pane');
mountTreeSplitter($('tree-divider'),directoryPanel);

mountHScroll($('tree'),$('directory-hscroll'));
const relationPanel=document.querySelector<HTMLElement>('.relation-panel');
if(relationPanel)mountHScroll(relationPanel,$('memory-hscroll'));

document.addEventListener('keydown',event=>{
  if(event.key==='Control'||event.key==='Meta')document.body.classList.add('ctrl-down');
});
document.addEventListener('keyup',event=>{
  if(event.key==='Control'||event.key==='Meta')document.body.classList.remove('ctrl-down');
});
window.addEventListener('blur',()=>document.body.classList.remove('ctrl-down'));

document.addEventListener('mousemove',event=>{
  document.body.classList.toggle('ctrl-down',event.ctrlKey||event.metaKey);
},{passive:true});
document.addEventListener('pointerdown',event=>{
  if(!(event.target as HTMLElement).closest('#context-menu'))$('context-menu').hidden=true;
  if(!(event.target as HTMLElement).closest('#study-more,#study-more-menu'))hideStudyMenu();

  if(document.getElementById('again-menu')&&!(event.target as HTMLElement).closest('#again-menu,#study-buttons'))session.closeAgainMenu();
});
function focusedEditor(){
  if(workspaceEditor.editors?.answer?.view.hasFocus)return {editor:workspaceEditor.editors.answer,section:'answer' as const};
  if(workspaceEditor.editors?.question.view.hasFocus)return {editor:workspaceEditor.editors.question,section:'question' as const};
  return null;
}

function currentReadingPosition():number{
  const editor=workspaceEditor.editors?.question;if(!editor)return 0;
  const view=editor.view;
  if(view.hasFocus)return editor.sourcePosition(view.state.selection.main.head);
  try{const block=view.lineBlockAtHeight(0);if(block.from>0)return editor.sourcePosition(block.from);}catch{}
  return 0;
}

function scrollEditorTo(position:number){
  const editor=workspaceEditor.editors?.question;if(!editor)return;
  const view=editor.view;
  try{
    const target=Math.max(0,Math.min(editor.editorPosition(position),view.state.doc.length));
    const line=view.lineBlockAt(target);
    view.scrollDOM.scrollTop=Math.max(0,line.top-40);
  }catch{}
}

const switcher=mountSwitcher({request,enqueue,open,error:message});

bindAppShortcuts({
  getState:()=>({
    study:session.study,
    editing:session.editing,
    answerShown:session.answerShown,
    currentCardId:workspaceEditor.current?.note.id??null,
    hasTaggableCard:!!workspaceEditor.current&&workspaceEditor.current.note.kind!=='folder',
    mode:windowFlags.mode,
    soloWindow,
    browserVisible:browser.visible,
  }),
  getConfiguration:()=>configuration,
  getCurrentDraft:()=>workspaceEditor.current,
  getSelectedNode:()=>tree.selectedNode(),
  getDirectoryCollapsed:()=>directoryCollapsed,
  getZone:()=>zone,
  directoryPanel,
  contextMenu:$('context-menu'),
  ignoreKeysOn:()=>editorModeButton,
  focusedEditor,
  focusedTableCell,
  commitFocusedTableCell,
  session,
  enqueue,
  undoLatest,
  cancelReselection:()=>anchorActions.cancelReselection(),
  hideStudyMenu,
  createExcerpt:(draft,section,kind,from,to,selected,fromEditor)=>createExcerpt(draft,section,kind,from,to,selected as AttachmentDocument|undefined,fromEditor),
  createParentAbove,
  showRelatedMenu:(draft,section,from,to,event)=>anchorActions.showRelatedMenu(draft,section,from,to,event),
  toggleDirectory,
  clearTreeSelection:()=>tree.clearSelection(),
  clearRelationsSelection:()=>relationsPanel.clearSelection(),
  directChildParent,
  newNode:(kind,parentId,content,anchor)=>newNode(kind,parentId,content as AttachmentDocument|undefined,anchor),
  createTopicInDefaultFolder:content=>createTopicInDefaultFolder(content as AttachmentDocument|undefined),
  navigateBack,
  navigateForward,
  revealInTree:id=>tree.reveal(id),
  showSwitcher:()=>switcher.show(),
  toggleCardTags:()=>cardTags.toggle(true),
  saveAndRefreshCounts:async()=>{await save();await refreshCounts();},
  renameNode:renameTreeNode,
  collapseAll:async()=>tree.collapseAll(),
  removeNode:remove,
  toggleHighlightKey,
  openPreferences,
});

let treeSyncFrame=0;
$('workspace').addEventListener('pointerdown',()=>{
  const id=workspaceEditor.current?.note.id;
  if(!id||tree.selectedNode()?.id===id)return;
  if(treeSyncFrame)return;
  treeSyncFrame=requestAnimationFrame(()=>{
    treeSyncFrame=0;
    const target=workspaceEditor.current?.note.id;
    if(!target)return;

    void tree.reveal(target).catch(()=>{});
  });
},true);
$('workspace').addEventListener('wheel',event=>{
  if(!event.ctrlKey||!event.deltaY)return;
  event.preventDefault();event.stopPropagation();
  const next=Math.max(10,Math.min(48,fontSize+(event.deltaY<0?1:-1)));
  if(next===fontSize)return;
  applyEditorFontSize(next,event);
  configuration.settings.fontSize=next;
  void request('settingSet',{key:'fontSize',value:next}).catch(error=>message(String(error)));
},{passive:false,capture:true});
$('resize').onpointerdown=event=>{
  const element=event.currentTarget as HTMLElement;element.setPointerCapture(event.pointerId);
  element.onpointermove=move=>document.documentElement.style.setProperty('--sidebar-width',Math.max(175,Math.min(520,innerWidth-move.clientX))+'px');
  element.onpointerup=()=>{
    element.onpointermove=null;element.onpointerup=null;
    void request('settingSet',{key:'sidebarWidth',value:parseInt(getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width'))});
  };
};
$('minimize').onclick=()=>window.reading.windowAction('minimize');

if(window.reading.platform==='linux')$('minimize').hidden=true;
$('maximize').onclick=()=>window.reading.windowAction('maximize');
$('close').onclick=()=>window.reading.windowAction('close');
window.addEventListener('error',event=>message(event.message));
window.addEventListener('unhandledrejection',event=>message(String(event.reason?.message||event.reason)));

const showLinkPicker=createLinkPicker({request,enqueue,open});

async function navigateBack():Promise<void>{await navHistory.back(id=>open(id));}

async function navigateForward():Promise<void>{await navHistory.forward(id=>open(id));}
async function refreshCounts(){
  tree.setCounts(await (zoneTree?zoneTree.counts():request<Record<string,FolderCounts>>('folderCounts')));
  renderStudyCounts(session.study,session.answerShown);
}
async function refreshPrerequisiteQueues(){

  await refreshRelations();
  if(session.study){
    const previous=session.study.item?.id;
    const next=await session.refreshSnapshot();
    if(!next){session.applyPresentation();return;}
    if(previous!==next.item?.id&&(!workspaceEditor.current||workspaceEditor.current.note.id===previous||workspaceEditor.current.note.id===next.item?.id)){
      await session.present();
      return;
    }
    session.applyPresentation();
  }
  await refreshCounts();
}
function emptyWorkspace(text:string){anchorActions.cancelReselection();workspaceEditor.clear();outline.refresh();void relationsPanel.show(null);window.reading.setEditorCard('workspace',null);$('workspace').replaceChildren();const empty=document.createElement('div');empty.className='empty';empty.textContent=text;$('workspace').append(empty);clearBreadcrumbs();session.renderControls();}

const preferences=new PreferencesDialog(async(draft,node,priority)=>{
  const result=await studyRequest('configSave',{settings:draft.settings,shortcuts:draft.shortcuts});
  const reordered=node&&await session.setPriority(node,priority);
  configuration=result;applyConfiguration();
  if(!reordered){
    await refreshCounts();
    await session.refreshAfterSettings();
  }
  return result;
},async(folderId,overrides)=>{
  await save();const result=await studyRequest('deckConfigSave',{folderId,overrides});
  await refreshCounts();await session.refreshAfterSettings();return result;
},nodeId=>void window.reading.openBrowserWindow('conflict',nodeId).catch(()=>{}),async(node,priority)=>{
  const reordered=await session.setPriority(node,priority);
  if(session.study&&!reordered){await session.refreshSnapshot();session.applyPresentation();}
});
const browserZone=windowFlags.browseZone;
const moveBrowserCards=async(ids:string[])=>{
  if(browserZone==='main')return chooseMoveFolder(movePickerDeps,parentId=>moveGroup(ids,parentId));
  const folders=await request<TreeNode[]>('zoneContainers',{zone:browserZone});
  await chooseMoveFolder(movePickerDeps,async containerId=>{
    const byOrigin=new Map<string,string[]>();
    for(const id of ids){
      const path=await request<TreeNode[]>('zonePath',{zone:browserZone,id});
      const origin=path.at(-1)?.parentId;
      if(!origin||origin===containerId)continue;
      const cards=byOrigin.get(origin)??[];
      cards.push(id);byOrigin.set(origin,cards);
    }
    if(!byOrigin.size)return;
    await request('zoneMoveCards',{zone:browserZone,containerId,cardIds:[...byOrigin.values()].flat()});
    recordUndo({run:async applied=>{
      for(const [origin,cardIds] of byOrigin)await request('zoneMoveCards',{zone:browserZone,containerId:origin,cardIds});
      applied();
      void browser.refresh();
    }});
    void browser.refresh();
  },{folders,excluded:new Set(),root:false});
};
const browser=new CardBrowser($('card-browser'),$('browser-rule'),$('browser-filters'),{
  run:enqueue,
  beforeOpen:async()=>{await save();if(session.study)await session.stop();browserOrigin=workspaceEditor.current?.note.id||null;},
  beforeQuery:save,
  reviewMemory:id=>{
    void relationsPanel.show(id).catch(error=>message(error.message||String(error)));
    return memoryTreeHost;
  },

  openWindow:id=>void request('cardWindow',{id}).catch(()=>{}),
  setEnabled:async(ids,enabled)=>{
    if(!ids.length)return;
    await save();
    const changes=await studyRequest('setStudyEnabledBatch',{ids,enabled});
    if(changes.length)recordUndo({run:async applied=>{
      await save();
      await studyRequest('restoreStudyEnabledBatch',{changes});
      applied();
      await refreshCounts();
      if(browser.visible)void browser.refresh();
    }});
    await refreshCounts();
  },
  moveTree:(nodes,parentId,peerId,allowCardParent,afterPeer)=>{
    if(browserZone==='main')void enqueue(()=>moveGroup(nodes.map(node=>node.id),parentId,peerId,true,allowCardParent,afterPeer));
  },
  moveAsParent:(nodes,target)=>{if(browserZone==='main')moveAsParent(nodes,target);},
  move:moveBrowserCards,
  remove:async ids=>{
    if(!ids.length)return;
    await save();
    const {selected,roots}=await request<{selected:number;roots:TreeNode[]}>('removalRoots',{ids});
    if(!roots.length)return;
    const discards=new Set(roots.filter(note=>browser.hasConflict(note.id)&&!note.hasChildren).map(note=>note.id));
    const confirmed=await ask(t('删除卡片'),'',t('删除选中的 ')+roots.length+t(' 张卡片')+
      (roots.length<selected?t('（其中 {0} 张是子卡片，随父级一起删除）',(selected-roots.length)):'')+
      (discards.size?t('？冲突卡片会写入删除版本。Ctrl+Z 仅恢复移入垃圾桶的卡片。'):t('？删除后可 Ctrl+Z 撤销。')));
    if(!confirmed)return;
    const removed=new Set<string>(),trashed:string[]=[];
    for(const note of roots){
      try{
        if(discards.has(note.id)){
          if((await window.reading.syncDiscardContent(note.id)).status!=='applied')continue;
        }else{
          await trashRequest('remove',{id:note.id});
          trashed.push(note.id);
        }
        workspaceEditor.forgetDraft(note.id);
        removed.add(note.id);
      }catch{}
    }
    if(!removed.size)return;
    const parents=roots.filter(node=>removed.has(node.id)).map(node=>node.parentId);
    if(trashed.length)recordUndo({run:async applied=>{
      await save();
      for(const id of trashed)await trashRequest('trashRestore',{id});
      applied();
      await refreshAnchors();
      await tree.refresh(parents);
      await refreshCounts();
      if(session.study){await session.refreshSnapshot();await session.present();}
      if(browser.visible)void browser.refresh();
    }});
    if(workspaceEditor.current&&!await request('get',{id:workspaceEditor.current.note.id}))emptyWorkspace(t('从待办树中选择卡片。'));
    await refreshAnchors();
    await tree.refresh(parents);
    await refreshCounts();
    if(session.study){await session.refreshSnapshot();await session.present();}
    await refreshRelations();
    if(browser.visible)void browser.refresh();
    message(t(trashed.length===removed.size?'已删除 {0} 张卡片，可按 Ctrl+Z 撤销。':'已删除 {0} 张卡片。',removed.size));
  },
  context:(row,event)=>void enqueue(async()=>{
    await save();
    if(row.deletedAt){browserTrashContext(row,event);return;}
    const note=await request<Material>('get',{id:row.id});
    if(!note)return;
    const deps=soloBrowser?{
      ...contextMenuDeps,
      showMovePicker:(node:TreeNode)=>void enqueue(()=>moveBrowserCards([node.id])),
      focusInTree:{
        label:browserZone==='review'?t('在复习树中聚焦'):browserZone==='system'?t('在体系树中聚焦'):t('在待办树中聚焦'),
        run:async(id:string)=>{
          if(browserZone==='review')await window.reading.openReviewWindow(id);
          else if(browserZone==='system')await window.reading.openSystemWindow(id);
          else await window.reading.focusTodoCard(id);
        },
      },
    }:contextMenuDeps;
    showContextMenu(deps,note,event,true,browser.hasConflict(row.id)?[['冲突文件…',()=>void browser.openConflict(row.id)]]:[]);
  }),
  contentChanged:async id=>{
    workspaceEditor.forgetDraft(id);
    if(workspaceEditor.current?.note.id===id)await open(id,undefined,true);
    await refreshCounts();
  },
  closed:async()=>{if(soloBrowser){window.reading.closeCardWindow();return;}if(!workspaceEditor.current&&browserOrigin&&await request('get',{id:browserOrigin}))await open(browserOrigin);browserOrigin=null;},

  closeLabel:soloBrowser?t('关闭窗口'):t('回到编辑'),
  visibility:visible=>{document.body.classList.toggle('browser-open',visible);$('open-browser').classList.toggle('is-active',visible);$('open-browser').setAttribute('aria-pressed',String(visible));if(!visible&&!soloBrowser&&memoryTreeHome&&memoryTreeHost.parentElement!==memoryTreeHome){memoryTreeHome.append(memoryTreeHost);void refreshRelations();}applyDirectory();},
});

const cardMenus=mountCardMenus({
  request,enqueue,save,message,
  currentDraft:()=>workspaceEditor.current,
  pickDirectCard,
  recordUndo,
  browser,
  tree:{refresh:(ids,extra)=>tree.refresh(ids,extra),reveal:id=>tree.reveal(id)},

  cancelPrerequisite:(targetId,direction,focusId)=>{
    const current=focusId??workspaceEditor.current?.note.id;
    if(!current)return;
    void enqueue(async()=>{
      const [id,prerequisiteId]=direction==='requires'?[current,targetId]:[targetId,current];
      await studyRequest('setPrerequisite',{id,prerequisiteId,mode:'ignore',expected:'require'});
      await refreshAfterLink('memory');
    });
  },
  relationsPanel:{openPicker:(id,kind,onPick,scope)=>relationsPanel.openPicker(id,kind,onPick,scope)},
  openCardInfo,

  openWorkspace:id=>{
    if(soloBrowser){void window.reading.focusTodoCard(id);return;}
    const previous=workspaceEditor.current?.note.id??null;
    void open(id);
    if(previous&&previous!==id)setReturnCard(previous);
  },
  refreshAfterLink,
  refreshCardKinds:async changed=>{
    const current=workspaceEditor.current?.note.id;
    for(const card of changed)workspaceEditor.forgetDraft(card.id);
    if(zoneTree)await refreshZoneTree();
    else await tree.refresh(changed.map(card=>card.parentId));
    if(current&&changed.some(card=>card.id===current))await open(current,undefined,true,'preserve');
    await refreshAfterLink('memory');
    await refreshCounts();
    if(browser.visible)void browser.refresh();
  },
  refreshOcclusionViews,
});
async function refreshStudyView(settings:boolean){
  if(settings){
    configuration=await studyRequest('configGet');
    applyConfiguration();
  }
  if(session.study){
    const previous=session.study;
    const next=await studyRequest('reviewRefresh',{sessionId:previous.sessionId});
    if(next){
      session.study=next;
      if(next.item?.id!==previous.item?.id||next.item?.token!==previous.item?.token){
        await save();
        await session.present();
      }else session.applyPresentation();
    }
  }
  const id=workspaceEditor.current?.note.id;
  if(id){
    const flags=await studyRequest('nodeStudy',{id});
    if(flags)patchCardFlags(id,flags);
    applyCardBadge();
  }
  await refreshCounts();
  await refreshRelations();
  await statistics.refreshCard();
  cardTags.refreshIfOpen();
  if(browser.visible)void browser.refresh();
}
bindWindowEvents({
  mode:windowFlags.mode,
  zone,
  hasZoneTree:!!zoneTree,
  soloBrowser,
  soloCard,
  soloWindow,
  request,
  studyRequest,
  enqueue,
  open,
  save,
  emptyWorkspace,
  commitFocusedTableCell,
  workspaceEditor,
  session,
  tree,
  browser,
  zoneTriage,
  setActiveReviewDeckId:id=>{activeReviewDeckId=id;},
  setActiveFolderId:id=>{activeFolderId=id;},
  setPinnedReturnCardId:id=>{pinnedReturnCardId=id;},
  setConfiguration:next=>{configuration=next;},
  applyConfiguration,
  renderBreadcrumbs,
  refreshCounts,
  refreshRelations,
  refreshAnchors,
  refreshStudyView,
  refreshZoneTree,
  refreshAfterDirectoryRemoval,
  recordCreation,
});
function applyDirectory(){
  outline.setVisible(!soloWindow&&!soloCard&&!browser.visible);
  document.body.classList.toggle('directory-collapsed',directoryCollapsed);
  applyDirectoryButton(zone,directoryCollapsed||browser.visible);
}
function toggleDirectory(){
  if(browser.visible){void browser.close().then(()=>{directoryCollapsed=false;applyDirectory();void request('settingSet',{key:'directoryCollapsed',value:false});});return;}
  directoryCollapsed=!directoryCollapsed;applyDirectory();void request('settingSet',{key:'directoryCollapsed',value:directoryCollapsed});
}
function hideStudyMenu(){$('study-more-menu').hidden=true;$('study-more').setAttribute('aria-expanded','false');}
function applyEditorFontSize(size:number,origin?:MouseEvent){
  const views=[workspaceEditor.editors?.question,workspaceEditor.editors?.answer].flatMap(editor=>editor?[editor.view]:[]);
  fontSize=size;
  applyViewsFontSize(views,size,origin);
}
function applyConfiguration(){applyEditorFontSize(configuration.settings.fontSize);document.documentElement.dataset.theme='dark';applyCustomCss(configuration.settings.customCss);}
async function openPreferences(tab:PreferenceTab|'settings'){await enqueue(save);preferences.open(tab==='settings'?'general':tab,configuration,tree.selectedNode()||workspaceEditor.current?.note||null);}
async function openDeckSettings(folderId:string,zoneNode?:TreeNode){
  await enqueue(save);
  const [deck,node]=await Promise.all([studyRequest('deckConfig',{folderId}),zoneNode??request<TreeNode|null>('get',{id:folderId})]);
  if(node)preferences.openDeck(deck,configuration,node);
}
mountZoneShell({
  mode:windowFlags.mode,
  zone,enqueue,save,shortcutTitle,
  focusedFolder:()=>activeFolderId||undefined,
  activeReviewDeck:()=>activeReviewDeckId,
  focusedCard:()=>session.study?.item?.id||workspaceEditor.current?.note.id||(tree.selectedNode()?.kind!=='folder'?tree.selectedNode()?.id:null)||null,
  toggleDirectory,
  toggleReviewSession:async()=>{if(!session.study)zoneTriage?.stop();await session.toggle('cards',activeReviewDeckId);},
  toggleReadingSession:()=>session.toggle('reading',activeFolderId||undefined),
  openStatistics,
  openTrash:()=>trash.open(),
  openPreferences,
});

$('study-pause').onclick=()=>session.pauseCard();
$('study-pause-review').onclick=()=>session.pauseReview();
$('study-bury').onclick=()=>session.bury();
$('study-undo').onclick=undoLatest;

$('study-priority').onclick=()=>void enqueue(async()=>{
  const item=session.study?.item,node=workspaceEditor.current?.note;
  if(item?.kind!=='reading'||node?.id!==item.id)return;
  const text=await ask(t('设置优先级（0–9，0 绝对优先、1 最高、9 最低）'),String(item.priority));
  if(text===null)return;
  const parsed=Number(text);
  if(!text.trim()||!Number.isInteger(parsed)||parsed<0||parsed>9){message(t('优先级需为 0–9 的整数。'));return;}
  if(parsed!==item.priority)await session.setPriority(node,parsed);
});
$('study-edit').onclick=()=>void enqueue(()=>session.toggleEditing());
$('study-more').onclick=()=>{const menu=$('study-more-menu');menu.hidden=!menu.hidden;$('study-more').setAttribute('aria-expanded',String(!menu.hidden));};
$('study-browse').onclick=()=>{hideStudyMenu();void window.reading.openBrowserWindow(undefined,workspaceEditor.current?.note.id||null,zone??undefined).catch(()=>{});};

for(const button of $('highlight-controls').querySelectorAll<HTMLButtonElement>('button'))button.onclick=()=>{
  const key=button.dataset.highlight as 'all'|HighlightKey|undefined;
  if(key)toggleHighlightKey(key);
};
function applyDirectoryTypes(){updateTreeFilters($('directory-filters'),directoryTypes);}
if(!zoneTree)bindTreeFilters($('directory-filters'),type=>void enqueue(async()=>{
  const all:TreeType[]=['topic','material','cloze'];
  if(type==='all')directoryTypes=directoryTypes.length===3?[]:[...all];
  else directoryTypes=directoryTypes.includes(type)?directoryTypes.filter(value=>value!==type):[...directoryTypes,type];
  applyDirectoryTypes();await tree.setTypes(directoryTypes);await request('settingSet',{key:'directoryTypes',value:directoryTypes});
}));

bindFilterPopoverBackdrop();
setInterval(()=>{
  if(soloWindow||soloCard||document.hidden||!document.hasFocus()||document.querySelector('dialog[open]')||session.busy)return;
  void enqueue(async()=>{await refreshCounts();if(session.study&&!session.study.item){const next=await session.refreshSnapshot();if(next?.item)await session.present();else session.renderControls();}});
},15000);
window.addEventListener('focus',()=>{
  if(soloWindow||soloCard||document.querySelector('dialog[open]')||session.busy)return;
  void refreshCounts().catch(()=>{});
});

mountSyncIndicator({
  read:()=>window.reading.syncStatus(true),
  openSettings:()=>void openPreferences('sync'),
  notify:message,
});

installScrollbarSizing();
void enqueue(async()=>{
  if(windowFlags.isSolo){
    const [config]=await Promise.all([studyRequest('configGet'),loadContextMenus().catch(()=>{})]);
    configuration=config;applyConfiguration();
    if(await mountSoloWindow(windowFlags,{request,enqueue,message,closeWindow:()=>window.reading.closeCardWindow(),browser})){
      performance.mark('reading-ready');
      return;
    }
  }
  const [config,collapsed,size,width,dbLast,localLast,savedTypes]=await Promise.all([
    studyRequest('configGet'),
    request<boolean>('settingGet',{key:'directoryCollapsed'}),
    request<number>('settingGet',{key:'fontSize'}),
    request<number>('settingGet',{key:'sidebarWidth'}),
    zoneTree?Promise.resolve(null):request<string|null>('settingGet',{key:'lastNode'}),
    window.reading.uiStateGet(zone?'lastNode.'+zone:'lastNode').catch(()=>null),
    zoneTree?Promise.resolve(null):request('settingGet',{key:'directoryTypes'}),
    zoneTree?Promise.resolve():loadContextMenus().catch(()=>{}),
  ]);
  configuration=config;applyConfiguration();
  directoryCollapsed=!!collapsed;applyDirectory();
  if(size)applyEditorFontSize(Math.max(10,Math.min(48,size)));
  document.documentElement.dataset.theme='dark';
  if(width)document.documentElement.style.setProperty('--sidebar-width',width+'px');
  if(zoneTree){
    await tree.initialize();
    const zoneLast=typeof localLast==='string'&&localLast?localLast:null;
    const lastNote=zoneLast?await request<Material|null>('get',{id:zoneLast}):null;
    if(lastNote?.kind===(zone==='review'?'cloze':'material'))await open(lastNote.id);
    else emptyWorkspace(zone==='review'?t('从复习树中选择卡片。'):t('从体系树中选择卡片。'));
    void refreshCounts().catch(()=>{});
    performance.mark('reading-ready');
    return;
  }

  const last=typeof localLast==='string'&&localLast?localLast:dbLast;
  if(windowFlags.mode==='main'&&typeof last==='string'&&last)void window.reading.uiStateSet('lastNode',last).catch(()=>{});
  const allTypes:TreeType[]=['topic','material','cloze'];
  directoryTypes=Array.isArray(savedTypes)?savedTypes.filter(type=>['topic','material','cloze'].includes(type)):allTypes;

  try{
    if(!localStorage.getItem('ir.directoryTypes.emptyIsAll')){
      if(directoryTypes.length===0)directoryTypes=[...allTypes];
      localStorage.setItem('ir.directoryTypes.emptyIsAll','1');
    }
  }catch{}
  applyDirectoryTypes();await tree.setTypes(directoryTypes);
  void refreshCounts().catch(()=>{});

  if(soloCard){
    document.body.classList.add('solo-card');
    if(await request('get',{id:soloCard}))await open(soloCard);
    else emptyWorkspace(t('这张卡片已被删除。'));
  }else if(last&&await request('get',{id:last}))await open(last);
  else{
    const roots=await request<{items:TreeNode[]}>('children',{});
    const first=roots.items[0];
    if(first){activeFolderId=first.id;await tree.reveal(first.id);emptyWorkspace(t('展开文件夹选择内容，或在文件夹内右键新建。'));}
    else emptyWorkspace(t('右键目录空白处新建文件夹。'));
  }
  performance.mark('reading-ready');
});
