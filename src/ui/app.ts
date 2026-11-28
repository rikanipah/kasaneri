import {loadContextMenus} from './context-menu-settings';
import {localizeMarkup} from './localize-markup';
import { t } from '../core/i18n';
import type { EditorMode } from './editor';
import { cardDocuments, projectDocument,type AttachmentDocument } from '../core/attachment-document';
import {DirectoryTree} from './tree';
import {bindTreeFilters,bindTreeSearch,bindTreeSort,updateTreeFilters,updateTreeToggle,type TreeType} from './tree-controls';
import {setIcon,type IconName} from './icons';
import {CardBrowser} from './browser';
import {mountCardTags} from './card-tags';
import {cardChoiceKind,cardChoiceLabel,cardChoiceRow,type CardChoiceKind} from './card-choice';
import {mountCardMenus} from './card-menus';
import {mountSwitcher} from './switcher';
import type {Schedule} from '../sync/study-changes';
import {CardRelationsPanel} from './card-relations';
import {StatisticsDialog} from './statistics';
import {renderStudyCounts} from './study-controls';
import {TrashDialog} from './trash';
import {TerminalDialog} from './terminal';
import {PreferencesDialog,type Configuration,type PreferenceTab} from './preferences';
import {DEFAULT_SETTINGS,DEFAULT_SHORTCUTS,type CommandId} from '../core/settings';
import type {ImageOcclusionUndo} from '../core/image-occlusion';
import type {Draft} from './draft';
import {isDirty} from './draft';
import {WorkspaceEditor} from './workspace-editor';
import {StudySession,type CardFlags} from './session';
import {createNavigationHistory} from './navigation';
import {readWindowFlags,mountSoloWindow} from './card-window';
import {createAnchorActions} from './anchor-actions';
import {mountSyncIndicator} from './sync-indicator';
import {installShortcuts} from './shortcuts';
import {showContextMenu,showBrowserTrashContext,type ContextMenuDeps} from './context-menu';
import {chooseMoveFolder,openMovePicker,openSelectionMenu,type MovePickerDeps} from './move-picker';
import {renderBreadcrumbs as renderBreadcrumbsView,selectSource as selectSourceView,refreshAnchors as refreshAnchorsView,type WorkspaceViewDeps} from './workspace-view';
import {newNode as newNodeAction,createMemoryChild as createMemoryChildAction,createTopicInDefaultFolder as createTopicInDefaultFolderAction,saveName as saveNameAction,recordCreation as recordCreationAction,untitledCard as untitledCardOf,type NodeActionsDeps} from './node-actions';
import {createUndoStack,type UndoEntry} from './undo-stack';
import type { Anchor,HighlightKey,HighlightVisibility,HighlightPasteInput,HighlightPasteResult,HighlightPasteUndo,Material,NodeKind,TreeNode,FolderCounts,StudySnapshot,DeckConfiguration,LaunchRequest,OpenedCard } from '../core/model';
import {registerFeatures} from '../features';

localizeMarkup();
for(const problem of registerFeatures())console.error('[features]',problem);
const $=<T extends HTMLElement=HTMLElement>(id:string)=>document.getElementById(id) as T;
const request=<T=any>(action:string,payload?:unknown)=>window.reading.request<T>(action,payload);
const statistics=new StatisticsDialog(request,change=>{
  recordUndo({run:async applied=>{
    await save();
    await request('setPrerequisite',{...change,mode:change.expected,expected:change.mode});
    applied();
    await refreshPrerequisiteQueues();
  }});
  void enqueue(refreshPrerequisiteQueues);
});
const trash=new TrashDialog(request,(id,parentId)=>void enqueue(async()=>{
  await refreshAnchors();
  await tree.refresh([null,parentId,id]);
  if(session.study){session.study=await request<StudySnapshot>('reviewRefresh');await session.present();}
  await refreshRelations();await refreshCounts();
  if(browser.visible)void browser.refresh();
}));
function shortcutKey(id:CommandId):string{try{return configuration?.shortcuts?.[id]||'';}catch{return '';}}
function shortcutTitle(label:string,id:CommandId):string{const key=shortcutKey(id),text=t(label);return key?t('{0}（快捷键 {1}）',text,key):text;}
function applyCardBadge():void{
  const badge=document.getElementById('card-state-badge');
  if(!badge)return;
  const id=workspaceEditor.current?.note.id;
  const flags=id?cardFlags.get(id):undefined;
  const isCard=workspaceEditor.current?.note.kind==='cloze';
  if(flags?.hold){badge.hidden=false;badge.textContent=t('留存判定');badge.title=t('留存判定：暂存点，可在浏览卡片里取消或删除');return;}
  if(flags?.buried){badge.hidden=true;badge.textContent='';return;}
  if(!id){badge.hidden=true;badge.textContent='';return;}
  if(flags?.dismissed){badge.hidden=false;badge.textContent=t('已完成');badge.title=t('这张卡片已完成：保留内容，不再出现在待办队列');return;}
  if(isCard){
    if(flags?.reviewEnabled!==false){badge.hidden=true;badge.textContent='';return;}
    if(flags?.pushEnabled===false||flags?.reviewed){badge.hidden=true;badge.textContent='';return;}
    else{badge.textContent=t('待办中');badge.title=t('这张检测卡在待办队列里（复习尚未开启）');}
    badge.hidden=false;return;
  }
  if(flags?.pushEnabled===false){badge.hidden=true;badge.textContent='';return;}
  badge.hidden=true;badge.textContent='';
}
const cardFlags=new Map<string,CardFlags>();
const patchCardFlags=(id:string,patch:CardFlags)=>cardFlags.set(id,{...(cardFlags.get(id)||{}),...patch});
const clearCardFlags=(id:string)=>{cardFlags.delete(id);};
const anchorCache=new Map<string,Anchor[]>();
const terminal=new TerminalDialog();
async function openCardInfo(id:string){try{await enqueue(save);await statistics.openCard(id);}catch(error){message((error as Error).message);}}
async function openStatistics(folderId?:string){try{await enqueue(save);await statistics.openOverview(folderId);}catch(error){message((error as Error).message);}}
const workspaceEditor=new WorkspaceEditor($('workspace'),{
  request,
  onSaved:()=>{void refreshAnchors();},
  onAutosave:()=>{void enqueue(async()=>{await save();await refreshCounts();});},
  onChange:recordTextChange,
  onPasteHighlight:pasteHighlight,
  onNavigate:target=>{void enqueue(()=>open(target));},
  onNavigateChoice:(ids,at,types)=>{void showLinkPicker(ids,at,types);},
  onInsertMenu:(event,attachment,fileLink)=>cardMenus.showEditorInsertMenu(event,attachment,fileLink),
  onAnchorContext:(event,ids,section)=>anchorActions.showAnchorMenu(event,ids,section),
  onSelectionContext:(event,section,from,to)=>void anchorActions.showSelectionAnchorMenu(event,section,from,to),
  onImageContext:(draft,section,event,image)=>cardMenus.showWorkspaceAttachmentMenu(draft,section,event,image),
  onAttachments:files=>window.reading.importFiles(files),
  onError:message,
});
const save=workspaceEditor.save;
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
  for(const id of ['menu-card-tags','menu-editor-mode','menu-priority'] as const){
    const item=document.getElementById(id) as HTMLButtonElement|null;
    if(item)item.hidden=!narrow;
  }
}
window.addEventListener('resize',applyCompactStudyTools);
applyCompactStudyTools();
$<HTMLButtonElement>('menu-card-tags')?.addEventListener('click',()=>{hideStudyMenu();$('card-tags').click();});
$<HTMLButtonElement>('menu-editor-mode')?.addEventListener('click',()=>{hideStudyMenu();setEditorMode(editorModes[editorMode].next);});
$<HTMLButtonElement>('menu-priority')?.addEventListener('click',()=>{hideStudyMenu();$('study-priority').click();});
let directoryCollapsed=false;
let browserOrigin:string|null=null;
const windowFlags=readWindowFlags(location.search);
const soloCard=windowFlags.cardId;
const soloBrowser=windowFlags.mode==='browser';
const soloWindow=windowFlags.isSolo;
let directoryTypes:TreeType[]=[];
let highlights:HighlightVisibility={extract:true,cloze:true,topic:true,related:true};

const session=new StudySession({
  request,enqueue,save,open,refreshCounts,emptyWorkspace,message,hideStudyMenu,applyCardBadge,scrollEditorTo,
  recordUndo:entry=>recordUndo(entry),
  canUndo:()=>undoStack.size()>0,
  shortcutKey,shortcutTitle,
  settings:()=>configuration.settings,
  current:()=>workspaceEditor.current,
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

for(const [id,name] of Object.entries({'toggle-directory':'panel-right-close','toggle-review':'play','toggle-reading':'book-open','open-browser':'panels-top-left','new-window':'copy','open-add-card':'square-plus','open-shortcuts':'keyboard','open-settings':'settings',minimize:'minus',maximize:'maximize-2',close:'x'}))setIcon($(id),name as IconName);

for(const button of document.querySelectorAll<HTMLElement>('button,summary'))button.tabIndex=-1;
document.addEventListener('focusin',event=>{
  const target=event.target as HTMLElement|null;
  if(target?.matches('button,summary'))target.blur();
});
document.addEventListener('mousedown',event=>{
  const target=event.target as HTMLElement|null;
  if(target&&target.closest('button,summary')&&!target.closest('#tree .tree-row'))event.preventDefault();
},true);
new MutationObserver(records=>{
  for(const record of records)for(const node of record.addedNodes){
    if(!(node instanceof HTMLElement))continue;
    const buttons=node.matches('button,summary')?[node as HTMLElement]:[...node.querySelectorAll<HTMLElement>('button,summary')];
    for(const button of buttons)button.tabIndex=-1;
  }
}).observe(document.body,{childList:true,subtree:true});
let noticeTimer:ReturnType<typeof setTimeout>|undefined;
function message(text:string):void{$('notice').textContent=text;$('notice').hidden=!text;
  if(noticeTimer)clearTimeout(noticeTimer);
  if(text)noticeTimer=setTimeout(()=>{$('notice').hidden=true;$('notice').textContent='';},3500);}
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
function recordTextChange(draft:Draft,section:'question'|'answer',value:string,typing:boolean):void{
  const previous=section==='answer'?draft.answer:draft.content;
  const now=Date.now();
  if(!typing||!undoStack.coalesceText({id:draft.note.id,section,previous,value,now})){
    const beforeDocument=section==='answer'?draft.documents.answer:draft.documents.content;
    const text={id:draft.note.id,section,before:previous,beforeDocument,after:value,typedAt:typing?now:0};
    recordUndo({text,run:async applied=>{
      await save();
      const note=await request<Material|null>('get',{id:text.id});
      const key=text.section==='answer'?'answer':'content';
      if(!note||note[key]!==text.after||browser.hasUnsavedEdit(note.id,note.content,note.answer))
        throw Error(t('正文已变化，无法撤销这次编辑。'));
      const documents={...cardDocuments(note.content,note.answer,note.documents),[key]:text.beforeDocument};
      const {revision}=await request<{revision:number}>('save',{id:note.id,revision:note.revision,
        content:documents.content.text,answer:documents.answer.text,documents});
      applied();
      const editor=workspaceEditor.editors?.[text.section];
      if(workspaceEditor.current?.note.id===note.id&&editor){
        const content=key==='content'?text.before:note.content,answer=key==='answer'?text.before:note.answer;
        workspaceEditor.current.note={...note,revision,content,answer,documents};
        workspaceEditor.current.content=workspaceEditor.current.savedContent=content;
        workspaceEditor.current.answer=workspaceEditor.current.savedAnswer=answer;
        workspaceEditor.current.documents=documents;
        editor.restoreDocument(text.beforeDocument);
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

function showCommittedHighlightText(id:string,section:'question'|'answer',document:AttachmentDocument,revision:number,caret?:number){
  const draft=workspaceEditor.current;
  if(draft?.note.id!==id){workspaceEditor.forgetDraft(id);return;}
  const key=section==='answer'?'answer':'content';
  const value=projectDocument(document);
  draft.documents={...draft.documents,[key]:document};
  draft.note={...draft.note,[key]:value,documents:draft.documents,revision};
  if(key==='answer')draft.answer=draft.savedAnswer=value;
  else draft.content=draft.savedContent=value;
  workspaceEditor.editors?.[section]?.restoreDocument(document,caret);
}

async function refreshHighlightMove(undo:HighlightPasteUndo){
  workspaceEditor.forgetDraft(undo.childId);
  const current=workspaceEditor.current;
  if(current&&current.note.id!==undo.targetId){
    const live=await request<Material|null>('get',{id:current.note.id});
    if(live&&workspaceEditor.current===current){
      current.note={...current.note,parentId:live.parentId,folderId:live.folderId,sourceId:live.sourceId,anchor:live.anchor};
      await renderBreadcrumbs(current.note);
    }
  }
  await tree.refresh([undo.previousParentId,undo.targetId]);
  await refreshAnchors();
  await refreshRelations();
  await refreshPrerequisiteQueues();
  await browser.reloadEdit(undo.targetId);
  if(browser.visible)void browser.refresh();
}

function pasteHighlight(draft:Draft,input:Omit<HighlightPasteInput,'targetRevision'>):void{
  void enqueue(async()=>{
    const editors=workspaceEditor.editors,editor=editors?.[input.section];
    if(workspaceEditor.current!==draft||!editor||
      JSON.stringify(editor.attachmentDocument())!==JSON.stringify(input.expectedDocument))
      throw Error(t('目标正文已变化，请重新粘贴。'));
    editors?.question.setUndoPending(true);
    editors?.answer?.setUndoPending(true);
    try{
      await save();
      const {revision,document,undo}=await request<HighlightPasteResult>('pasteHighlight',{...input,targetRevision:draft.note.revision});
      recordUndo({run:async applied=>{
        await save();
        const restored=await request<{revision:number;document:AttachmentDocument}>('undoHighlightPaste',undo);
        applied();
        showCommittedHighlightText(undo.targetId,undo.section,restored.document,restored.revision);
        await refreshHighlightMove(undo);
      }});
      showCommittedHighlightText(input.targetId,input.section,document,revision,input.from+input.document.text.length);
      await refreshHighlightMove(undo);
    }finally{
      editors?.question.setUndoPending(false);
      editors?.answer?.setUndoPending(false);
    }
  });
}

const navHistory=createNavigationHistory(200);
let openedReadingPosition:{id:string;position:number}|null=null;
async function open(id:string,source?:Anchor,force=false,treeScroll:'center'|'preserve'|'selected'='center'):Promise<void>{
  await save();
  if(workspaceEditor.current?.note.id===id&&!force){
    if(session.editing&&session.study?.item?.id!==id)session.editing=false;
    if(treeScroll==='preserve')tree.selectNode(id);
    else if(treeScroll==='center'&&tree.selectedNode()?.id!==id)await tree.reveal(id);
    browser.markActive(id,workspaceEditor.current.note.folderId);
    if(source)selectSource(source);
    return;
  }
  const workspace=$('workspace'),wasInert=workspace.inert;
  workspace.inert=true;
  try{
    await save();
    const opened=await window.reading.readEditorCard('workspace',id);
    if(opened?.note&&opened.note.kind!=='folder')await mountEditor(opened,source,treeScroll);
  }catch(error){
    if(treeScroll==='selected'&&workspaceEditor.current&&tree.selectedNode()?.id===id)tree.selectNode(workspaceEditor.current.note.id);
    throw error;
  }finally{
    workspace.inert=wasInert;
    window.reading.setEditorCard('workspace',workspaceEditor.current?.note.id??null);
  }
}
async function mountEditor(opened:OpenedCard,source:Anchor|undefined,treeScroll:'center'|'preserve'|'selected'):Promise<void>{
  const note=opened.note;
  const {id}=note;
  const previousId=workspaceEditor.current?.note.id;
  const {anchors,highlights:nextHighlights}=workspaceEditor.mount(opened,{
    mode:editorMode,audioAutoplay:!!configuration.settings.audioAutoplay,
    presentation:draft=>session.presentationFor(draft),
  });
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
  session.applyPresentation();
  message('');
  if(source)selectSource(source);
  cardTags.refreshIfOpen();
}
const workspaceViewDeps:WorkspaceViewDeps={
  request,enqueue,open,
  tree:{reveal:id=>tree.reveal(id)},
  setActiveFolder:id=>{activeFolderId=id;},
  currentDraft:()=>workspaceEditor.current,
  editors:()=>workspaceEditor.editors,
  cacheAnchors:(id,anchors)=>{anchorCache.set(id,anchors);},
  plain:()=>windowFlags.mode==='card',
};
const renderBreadcrumbs=(note:Material)=>renderBreadcrumbsView(workspaceViewDeps,note);
const selectSource=(source:Anchor)=>selectSourceView(workspaceViewDeps.editors,source);
const refreshAnchors=()=>refreshAnchorsView(workspaceViewDeps);

const cardTags=mountCardTags({request,enqueue,currentCardId:()=>workspaceEditor.current?.note.id??null,flags:id=>cardFlags.get(id)});
async function createExcerpt(draft:Draft|null,section:'question'|'answer',kind:'extract'|'cloze',from:number,to:number):Promise<void>{
  const source=draft?(section==='answer'?draft.answer:draft.content):'';
  const selected=to>from?source.slice(from,to):'';
  const hasSelection=!!selected.trim();
  void enqueue(async()=>{
    if(draft&&workspaceEditor.current!==draft)return;
    if(draft)await save();
    if(draft&&(section==='answer'?draft.answer:draft.content)!==source)return;
    const focus=tree.selectedNode();
    const parentId=await safeParentId(focus?.id??(hasSelection&&draft?draft.note.id:null));
    const payload={parentId,kind:kind==='cloze'?'cloze':'material',
      ...(hasSelection?{content:selected}:{}),
      ...(kind==='cloze'?{answer:''}:{}),
      ...(hasSelection&&draft&&draft.note.kind!=='cloze'&&parentId===draft.note.id?
        {from,to,section,revision:draft.note.revision}:{})};
    const result=await request<{node:Material;undoable:boolean}>('create',payload);
    recordCreation(result.node);
    await tree.refresh([parentId,focus?.parentId??null],parentId);
    await refreshRelations();
    await refreshCounts();
    message(kind==='cloze'?t('已生成检测卡。'):t('已生成提取卡。'));
    if(draft)await refreshAnchors();
  });
}
async function createRelativeCard(
  relation:'parent'|'sibling'|'child',
  kind:'topic'|'material'|'cloze',
  draft:Draft,section:'question'|'answer',from:number,to:number,
):Promise<void>{
  const source=section==='answer'?draft.answer:draft.content;
  const selected=to>from?source.slice(from,to):'';
  const hasSelection=!!selected.trim();
  if(!hasSelection){
    const focus=tree.selectedNode();
    if(kind==='topic'){
      if(focus)void newNode('topic',focus.id);
      else void createTopicInDefaultFolder();
    }else void createExcerpt(null,'question',kind==='cloze'?'cloze':'extract',0,0);
    return;
  }
  await enqueue(async()=>{
    if(workspaceEditor.current!==draft)return;
    await save();
    if((section==='answer'?draft.answer:draft.content)!==source)return;
    const cardId=draft.note.id;
    const parentId=relation==='child'?cardId:await safeParentId(draft.note.parentId);
    const {node:created}=await request<{node:Material}>('create',{parentId,kind,
      content:selected,from,to,section,revision:draft.note.revision,sourceId:cardId,
      ...(kind==='cloze'?{answer:''}:{})});
    if(relation==='parent'){
      const moved=await request<{moved:Array<{id:string;parentId:string|null}>;order:Array<{id:string;before:number;after:number}>}>(
        'moveCards',{ids:[cardId],parentId:created.id,allowCardParent:true});
      recordUndo({run:async applied=>{
        await save();
        await request('restoreMovedCards',{previous:moved.moved,order:moved.order,expectedParentId:created.id});
        await request('undoCreation',{id:created.id});
        applied();
        workspaceEditor.forgetDraft(created.id);
        await tree.refresh([parentId,cardId]);
        await refreshRelations();
        await refreshAnchors();
        await refreshCounts();
      }});
    }else recordCreation(created);
    await tree.refresh(relation==='parent'?[parentId,cardId,created.id]:[parentId,cardId],relation==='parent'?created.id:cardId);
    if(relation==='parent')await tree.reveal(created.id);
    await refreshRelations();
    await refreshCounts();
    if(hasSelection)await refreshAnchors();
    const live=await request<Material|null>('get',{id:cardId});
    if(live&&workspaceEditor.current?.note.id===cardId){workspaceEditor.current.note=live;await renderBreadcrumbs(live);}
    message(kind==='cloze'?t('已生成检测卡。'):kind==='topic'?t('已生成主题卡。'):t('已生成提取卡。'));
  });
}
async function safeParentId(id:string|null|undefined):Promise<string>{
  if(id){
    const node=await request<TreeNode|null>('get',{id});
    if(node)return id;
  }
  return 'folder:unfiled';
}
const prompt=$<HTMLDialogElement>('prompt');
async function ask(heading:string,initial:string,description?:string):Promise<string|null>{
  $('prompt-title').textContent=heading;
  $('prompt-text').textContent=description||'';$('prompt-text').hidden=!description;
  const input=$<HTMLInputElement>('prompt-input');input.value=initial;input.hidden=!!description;input.required=!description;
  const accept=$<HTMLButtonElement>('prompt-accept');
  accept.textContent=description?t('删除'):t('确定');
  input.onkeydown=event=>{
    if(event.isComposing||event.key!=='Enter')return;
    event.preventDefault();
    accept.click();
  };
  prompt.returnValue='';prompt.showModal();if(!description){input.focus();input.select();}
  return new Promise(resolve=>prompt.addEventListener('close',()=>{
    resolve(prompt.returnValue==='accept'?(description?'confirmed':input.value.trim()||null):null);
  },{once:true}));
}
const nodeActionsDeps:NodeActionsDeps={
  ask,request,enqueue,save,open,breadcrumbs:renderBreadcrumbs,emptyWorkspace,
  tree:{refresh:(ids,extra)=>tree.refresh(ids,extra),reveal:id=>tree.reveal(id),update:node=>tree.update(node)},
  browser:{
    get visible(){return browser.visible;},
    close:()=>browser.close(),
    refresh:()=>browser.refresh(),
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
const newNode=(kind:'folder'|'topic'|'material'|'cloze',parentId:string|null,content?:string,
  anchor?:{from:number;to:number;section:'question'|'answer';revision:number},options?:{jump?:boolean})=>
  newNodeAction(nodeActionsDeps,kind,parentId,content,anchor,options);
const createMemoryChild=(id:string,kind:'topic'|'material'|'cloze',title?:string)=>
  createMemoryChildAction(nodeActionsDeps,id,kind,title);
const saveName=(node:TreeNode,title:string)=>saveNameAction(nodeActionsDeps,node,title);
const recordCreation=(node:TreeNode)=>recordCreationAction(nodeActionsDeps,node);

async function loadLaunch(id:string):Promise<LaunchRequest|undefined>{
  const note=await request<Material>('get',{id});
  return note.metadata?.launch as LaunchRequest|undefined;
}
async function launchCurrent(id:string):Promise<void>{
  try{
    const launch=await loadLaunch(id);if(!launch)return;
    const result=await window.reading.launch(launch);
    message(result.ok?(t('已启动：{0}',launch.command)):t('未能启动'));
  }catch(error){message(error instanceof Error?error.message:String(error));}
}
async function setLaunch(id:string):Promise<void>{
  const launch=await loadLaunch(id);
  const value=await ask(t('启动程序'),launch?.command||'cmd','');
  if(value===null)return;
  const command=value.trim()||'cmd';
  await request('nodeMetadata',{id,patch:{launch:{command}}});
  message(t('已保存启动命令：{0}',command));
}
async function rename(node:TreeNode):Promise<void>{
  if(!focusedEditor()){
    const destination=tree.host.getClientRects().length?tree.host:$('editor-stack');
    destination.focus({preventScroll:true});
  }
  const title=await ask(t('修改显示名'),node.title);
  if(!title)return;
  await saveName(node,title);
}
async function moveNode(node:TreeNode,parentId:string|null){
  await save();
  const live=await request<Material|null>('get',{id:node.id});
  if(!live)throw Error(t('卡片已删除。'));
  const previous=live.parentId;
  if(previous===parentId)return;
  await request('move',{id:node.id,parentId});
  recordUndo({run:async applied=>{
    await save();
    await request('restoreMove',{id:node.id,parentId:previous,expectedParentId:parentId});
    applied();
    await refreshMovedNode(node.id,parentId,previous);
    message(t('已把「{0}」移回原处。',node.title));
  }});
  await refreshMovedNode(node.id,previous,parentId);
}
async function refreshMovedNode(id:string,previous:string|null,parentId:string|null,otherParents:Array<string|null>=[]){
  await tree.refresh([previous,parentId,...otherParents]);
  await tree.reveal(id);
  if(workspaceEditor.current){
    const live=await request<Material|null>('get',{id:workspaceEditor.current.note.id});
    if(live){workspaceEditor.current.note=live;activeFolderId=live.folderId;await renderBreadcrumbs(live);}
  }
  await refreshRelations();
  await refreshCounts();
}

async function moveGroup(ids:string[],parentId:string|null,peerId?:string,includeFolders=false,allowCardParent=false,afterPeer=false):Promise<void>{
  await save();
  const {moved:previous,order}=await request<{
    moved:Array<{id:string;parentId:string|null}>;
    order:Array<{id:string;before:number;after:number}>;
  }>('moveCards',{ids,parentId,peerId,includeFolders,allowCardParent,afterPeer});
  if(!previous.length)return;
  const [first,...others]=previous;
  const refresh=async()=>{
    await refreshMovedNode(first.id,first.parentId,parentId,others.map(item=>item.parentId));
    if(ids.length>1&&includeFolders)tree.selectMany(ids);
    if(browser.visible)void browser.refresh();
  };
  recordUndo({run:async applied=>{
    await save();
    await request('restoreMovedCards',{previous,order,expectedParentId:parentId});
    applied();
    await refresh();
  }});
  await refresh();
}

async function remove(node:TreeNode,mode:'single'|'branch'='branch'):Promise<void>{
  if(configuration.settings.confirmDelete){
    const title=node.kind==='folder'?t(mode==='single'?'仅删除文件夹':'删除整个文件夹'):t(mode==='single'?'仅删除此卡':'删除全部卡片');
    const detail=!node.hasChildren?'':mode==='single'
      ?t(node.parentId===null?'子级会保留并移到上一级，其中的卡片会移入「默认」。':'子级会保留并移到上一级。')
      :t('里面的内容会一起进垃圾桶，恢复时整棵子树一起回来。');
    const confirmed=await ask(title,'',t('删除「{0}」？{1}可撤销（Ctrl+Z）或到垃圾桶恢复。',node.title,detail));
    if(!confirmed)return;
  }
  await enqueue(async()=>{
    await save();
    const wasCurrent=workspaceEditor.current?.note.id===node.id;
    const result=await request<{destinationId:string|null}>('remove',{id:node.id,mode});workspaceEditor.forgetDraft(node.id);
    recordUndo({run:async applied=>{
      await save();
      const restored=await request<{parentId:string|null;title:string}>('trashRestore',{id:node.id});
      applied();
      await refreshAnchors();
      await tree.refresh([null,restored.parentId,result.destinationId,node.id]);
      await tree.reveal(node.id);
      if(session.study){
        session.study=await request<StudySnapshot>('reviewFocus',{id:node.id}).catch(()=>null)??await request<StudySnapshot>('reviewRefresh');
        await session.present();
        if(session.study?.item?.id!==node.id)await open(node.id,undefined,true);
        await tree.reveal(node.id);
      }
      else if(!workspaceEditor.current&&node.kind!=='folder')await open(node.id,undefined,false,'preserve');
      await refreshRelations();
      await refreshCounts();
      if(browser.visible)void browser.refresh();
      message(t('已撤销删除：「{0}」',restored.title));
    }});
    if(!session.study&&wasCurrent){
      emptyWorkspace(t('从目录树中选择卡片。'));
    }
    await refreshAnchors();
    await tree.refresh([null,node.parentId,result.destinationId]);
    if(!session.study){
      if(workspaceEditor.current){
        const live=await request<Material|null>('get',{id:workspaceEditor.current.note.id});
        if(live){workspaceEditor.current.note=live;activeFolderId=live.folderId;await renderBreadcrumbs(live);}
        else{activeFolderId=null;emptyWorkspace(t('从目录树中选择卡片。'));}
      }
      else if(activeFolderId===node.id)activeFolderId=null;
    }
    await refreshCounts();
    if(session.study){session.study=await request<StudySnapshot>('reviewRefresh');await session.present();}
    await refreshRelations();
    if(browser.visible)void browser.refresh();
  });
}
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
  currentCardId:()=>workspaceEditor.current?.note.id??null,
  session,
  emptyWorkspace,
  browser:{
    get visible(){return browser.visible;},
    refresh:()=>browser.refresh(),
  },
  confirmDelete:()=>!!configuration.settings.confirmDelete,
};
const showMovePicker=(node:TreeNode)=>openMovePicker(movePickerDeps,node);
const showSelectionMenu=(nodes:TreeNode[],event:MouseEvent)=>openSelectionMenu(movePickerDeps,nodes,event);

const createTopicInDefaultFolder=(content?:string)=>createTopicInDefaultFolderAction(nodeActionsDeps,content);

const anchorActions=createAnchorActions({
  request,enqueue,save,recordUndo,
  open:(id,source,force)=>open(id,source,force,'preserve'),
  current:()=>workspaceEditor.current,
  editorFor:section=>workspaceEditor.editors?.[section]??null,
  forgetDraft:id=>workspaceEditor.forgetDraft(id),
  refreshAnchors,refreshCounts,
  browser:{visible:()=>browser.visible,hasUnsavedEdit:(id,content,answer)=>browser.hasUnsavedEdit(id,content,answer),
    reloadEdit:id=>browser.reloadEdit(id),refresh:()=>browser.refresh()},
  createRelativeCard,
  isDirected:id=>{
    const draft=workspaceEditor.current;
    return !!draft&&(anchorCache.get(draft.note.id)??[]).some(anchor=>anchor.highlight==='related'&&anchor.nodeId===id);
  },
  pickRelatedCard:(draft,section,from,to)=>{
    relationsPanel.openPicker(draft.note.id,'related',targetId=>{
      void enqueue(async()=>{
        if(workspaceEditor.current!==draft)return;
        await save();
        await request('setDirectedHighlight',{sourceId:draft.note.id,targetId,from,to,section,revision:draft.note.revision});
        await refreshAnchors();
        await refreshRelations();
      });
    });
  },
  focusInMemoryTree:id=>relationsPanel.focusCard(id),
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
function linkCards(ids:string[],target:string,kind:'memory'|'related',requirePrerequisite=false){
  void enqueue(async()=>{
    try{
      for(const id of ids)if(id!==target)await request(kind==='memory'?'addMemoryChild':'addRelatedCard',{id:target,targetId:id,requirePrerequisite});
    }catch(cause){
      const error=cause instanceof Error?cause.message:String(cause);
      message(error.replace(/^Error invoking remote method 'reading:request': Error: /,''));
    }finally{await refreshAfterLink(kind);}
  });
}
const relationsPanel=new CardRelationsPanel($('card-relations'),$('relation-picker'),{
  add:(id,targetId,kind)=>linkCards([targetId],id,kind,kind==='memory'),
  dragged:()=>tree.draggedCards().map(node=>node.id),
  link:linkCards,
  open:id=>cardMenus.openMemoryCard(id),
  context:(targetId,kind,relation,event)=>cardMenus.relationContext(targetId,kind,relation,event),
  error:message,
});
function refreshRelations():Promise<void>{
  return relationsPanel.show(!soloCard&&workspaceEditor.current!==null&&workspaceEditor.current.note.kind!=='folder'?workspaceEditor.current.note.id:null);
}
const untitledCard=untitledCardOf();
const contextMenuDeps:ContextMenuDeps={
  currentCardId:()=>workspaceEditor.current?.note.id??null,
  session,
  tree:{selectedForMove:node=>tree.selectedForMove(node)},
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
  createMemoryChild,
  memoryActions:(id,kind)=>cardMenus.memoryActions(id,kind),
  untitledCard,
  launchCurrent,
  setLaunch,
  loadLaunch,
  openTerminal:cwd=>terminal.open(cwd),
  remove,
  ask,
  request,enqueue,save,message,recordUndo,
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
const tree=new DirectoryTree($('tree'),{
  select:node=>void enqueue(async()=>{
    if(node.kind==='folder'){
      if(tree.selectedNode()?.id!==node.id)return;
      activeFolderId=node.id;
      if(browser.visible)browser.filterFolder(node.id);
    }else await open(node.id,undefined,false,'selected');
  }),
  context,rename:node=>void rename(node),
  move:(nodes,parentId,peerId,allowCardParent,afterPeer)=>void enqueue(()=>moveGroup(nodes.map(node=>node.id),parentId,peerId,true,allowCardParent,afterPeer)),
  deselect:()=>{activeFolderId=null;},
},directoryToggle);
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
for(const button of document.querySelectorAll<HTMLElement>('.tree-sort-button'))setIcon(button,'list-ordered');
bindTreeSort($('directory-sort'),'ir.directoryTree.sort',sort=>tree.setSort(sort));
for(const button of document.querySelectorAll<HTMLElement>('.tree-search-button'))setIcon(button,'search');
const searchTreeCards=(query:string)=>request<TreeNode[]>('search',{query});
const openTreeSearchResult=(id:string)=>void enqueue(()=>open(id));
bindTreeSearch($('directory-search'),searchTreeCards,openTreeSearchResult,message);
bindTreeSearch($('memory-search'),searchTreeCards,openTreeSearchResult,message);

const treeDivider=$('tree-divider'),directoryPanel=$('directory-pane');
let treeSplit=62;
function resizeTrees(value:number){
  treeSplit=Math.round(Math.max(15,Math.min(85,value)));
  directoryPanel.style.setProperty('--directory-ratio',String(treeSplit/100));
  treeDivider.setAttribute('aria-valuenow',String(treeSplit));
}
try{
  const saved=localStorage.getItem('ir.treeSplit');
  if(saved!==null&&Number.isFinite(Number(saved)))treeSplit=Number(saved);
}catch{}
resizeTrees(treeSplit);
function saveTreeSplit(){try{localStorage.setItem('ir.treeSplit',String(treeSplit));}catch{}}
treeDivider.onpointerdown=event=>{
  if(event.button!==0)return;
  treeDivider.setPointerCapture(event.pointerId);
};
treeDivider.onpointermove=event=>{
  if(!treeDivider.hasPointerCapture(event.pointerId))return;
  const bounds=directoryPanel.getBoundingClientRect();
  const available=bounds.height-treeDivider.offsetHeight;
  if(available>0)resizeTrees((event.clientY-bounds.top-treeDivider.offsetHeight/2)/available*100);
};
treeDivider.onlostpointercapture=saveTreeSplit;
treeDivider.onkeydown=event=>{
  if(event.key!=='ArrowUp'&&event.key!=='ArrowDown')return;
  event.preventDefault();
  resizeTrees(treeSplit+(event.key==='ArrowUp'?-3:3));
  saveTreeSplit();
};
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
installShortcuts({
  state:()=>({
    study:session.study,
    editing:session.editing,
    answerShown:session.answerShown,
    currentCardId:workspaceEditor.current?.note.id??null,
    soloWindow,
    browserVisible:browser.visible,
  }),
  focusedEditor,
  ignoreKeysOn:()=>editorModeButton,
  actions:{
    undoLatest,
    undoShortcut:()=>configuration.shortcuts.undoReview,
    shortcutOf:id=>configuration.shortcuts[id],
    escape:()=>{anchorActions.cancelReselection();$('context-menu').hidden=true;hideStudyMenu();session.closeAgainMenu();},
    excerpt:kind=>{
      const focused=focusedEditor();
      if(!workspaceEditor.current){void createExcerpt(null,'question',kind,0,0);return;}
      const from=focused?focused.editor.sourcePosition(focused.editor.view.state.selection.main.from):0;
      const to=focused?focused.editor.sourcePosition(focused.editor.view.state.selection.main.to):0;
      void createExcerpt(workspaceEditor.current,focused?focused.section:'question',kind,from,to);
    },
    newParent:kind=>{
      const draft=workspaceEditor.current;
      if(!draft)return;
      const focused=focusedEditor();
      const from=focused?focused.editor.sourcePosition(focused.editor.view.state.selection.main.from):0;
      const to=focused?focused.editor.sourcePosition(focused.editor.view.state.selection.main.to):0;
      void createRelativeCard('parent',kind,draft,focused?focused.section:'question',from,to);
    },
    toggleReading:()=>void enqueue(()=>session.toggle('reading')),
    toggleDirectory,
    clearTreeSelection:()=>{
      if(directoryCollapsed)return;
      const popup=directoryPanel.querySelector<HTMLElement>('.tree-popup:popover-open');
      if(popup){popup.hidePopover();return;}
      const menu=$('context-menu');
      if(!menu.hidden){menu.hidden=true;return;}
      tree.clearSelection();
      relationsPanel.clearSelection();
    },
    browse:()=>void window.reading.openBrowserWindow(undefined,workspaceEditor.current?.note.id||null).catch(()=>{}),
    showAnswer:()=>session.revealAnswer(),
    grade:rating=>{if(session.answerShown)session.grade({rating});},
    read:action=>session.grade({action}),
    enroll:()=>{if(session.study?.item)session.enroll(session.study.item.id);},
    blank:()=>{
      const parent=tree.selectedNode();
      const focused=focusedEditor();
      const content=focused?.editor.selectedText();
      const selection=focused?.editor.view.state.selection.main;
      const anchored=!!focused&&!!parent&&!!workspaceEditor.current&&parent.id===workspaceEditor.current.note.id&&!!selection&&selection.from!==selection.to;
      if(anchored&&workspaceEditor.current?.note.kind!=='cloze'){
        void newNode('topic',parent!.id,content,{
          from:focused!.editor.sourcePosition(selection!.from),
          to:focused!.editor.sourcePosition(selection!.to),
          section:focused!.section,revision:workspaceEditor.current!.note.revision,
        });
      }else if(parent)void newNode('topic',parent.id,content);
      else void createTopicInDefaultFolder(content);
    },
    navBack:()=>void navigateBack(),
    navForward:()=>void navigateForward(),
    stopCard:()=>session.pauseCard(),
    pauseReview:()=>session.pauseReview(),
    bury:()=>session.bury(),
    revealInTree:()=>{if(workspaceEditor.current?.note)void enqueue(()=>tree.reveal(workspaceEditor.current!.note.id));},
    editCard:()=>{if(session.study?.item)void enqueue(()=>session.toggleEditing());},
    wrap:kind=>{const focused=focusedEditor();if(focused)focused.editor.toggleWrap(kind==='bold'?'**':'*');},
    addCard:()=>void window.reading.openAddCardWindow(activeFolderId||workspaceEditor.current?.note.folderId||null).catch(()=>{}),
    search:()=>switcher.show(),
    save:()=>void enqueue(async()=>{await save();await refreshCounts();}),
    rename:()=>{const node=tree.selectedNode()||workspaceEditor.current?.note;if(node)void rename(node);},
    collapseAll:()=>void enqueue(async()=>tree.collapseAll()),
    deleteCurrentCard:()=>{if(workspaceEditor.current)void remove(workspaceEditor.current.note);},
    preferences:tab=>void openPreferences(tab),
  },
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
  fontSize=Math.max(10,Math.min(48,fontSize+(event.deltaY<0?1:-1)));
  configuration.settings.fontSize=fontSize;
  document.documentElement.style.setProperty('--text-size',fontSize+'px');
  void request('settingSet',{key:'fontSize',value:fontSize});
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
window.reading.onCloseRequested(()=>{
  const occlusion=$<HTMLDialogElement>('image-occlusion');
  if(occlusion.open)occlusion.close();
  void enqueue(async()=>{
    document.body.inert=true;
    try{
      await save();
      if(!soloCard&&!soloWindow){
        await browser.flushEdit();
        const lastId=workspaceEditor.current?.note.id||null;
        await request('settingSet',{key:'lastNode',value:lastId});
        void window.reading.uiStateSet('lastNode',lastId).catch(()=>{});
      }
      window.reading.confirmClose();
    }catch(error){
      document.body.inert=false;
      throw error;
    }
  });
});
window.addEventListener('error',event=>message(event.message));
window.addEventListener('unhandledrejection',event=>message(String(event.reason?.message||event.reason)));

async function showLinkPicker(ids:string[],at:{x:number;y:number},types:Record<string,string>={}):Promise<void>{
  document.getElementById('link-picker')?.remove();
  const box=document.createElement('div');box.id='link-picker';box.setAttribute('role','menu');
  for(const [index,id] of ids.entries()){
    let label=id,kind=(types[id]??'topic') as CardChoiceKind;
    try{
      const node=await request<TreeNode>('get',{id});
      if(node){
        label=cardChoiceLabel(node);
        if(!types[id])kind=cardChoiceKind(node);
      }
    }catch{}
    if(index)box.append(document.createElement('hr'));
    const row=cardChoiceRow(kind,label);
    row.button.onclick=()=>{box.remove();void enqueue(()=>open(id));};
    box.append(row.button);
  }
  box.style.left=Math.max(8,Math.min(window.innerWidth-306,at.x+6))+'px';
  box.style.top=Math.max(8,Math.min(window.innerHeight-160,at.y+6))+'px';
  document.body.append(box);
  const dismiss=(event:PointerEvent)=>{if(!box.contains(event.target as Node)){box.remove();document.removeEventListener('pointerdown',dismiss);}};
  setTimeout(()=>document.addEventListener('pointerdown',dismiss),0);
  document.addEventListener('keydown',function escape(event){if(event.key==='Escape'){box.remove();document.removeEventListener('keydown',escape);}},{once:true});
}

async function navigateBack():Promise<void>{await navHistory.back(id=>open(id));}
async function navigateForward():Promise<void>{await navHistory.forward(id=>open(id));}
async function refreshCounts(){
  tree.setCounts(await request<Record<string,FolderCounts>>('folderCounts'));
  renderStudyCounts(session.study,session.answerShown);
}
async function refreshPrerequisiteQueues(){
  if(session.study){
    const previous=session.study.item?.id;
    session.study=await request<StudySnapshot>('reviewRefresh');
    if(previous!==session.study.item?.id&&(!workspaceEditor.current||workspaceEditor.current.note.id===previous||workspaceEditor.current.note.id===session.study.item?.id)){
      await session.present();
      return;
    }
    session.applyPresentation();
  }
  await refreshCounts();
}
function emptyWorkspace(text:string){anchorActions.cancelReselection();workspaceEditor.clear();void relationsPanel.show(null);window.reading.setEditorCard('workspace',null);$('workspace').replaceChildren();const empty=document.createElement('div');empty.className='empty';empty.textContent=text;$('workspace').append(empty);$('breadcrumbs').replaceChildren();session.renderControls();}
const preferences=new PreferencesDialog(async(draft,node,priority)=>{
  const result=await request<Configuration>('configSave',{settings:draft.settings,shortcuts:draft.shortcuts});
  const reordered=node&&await session.setPriority(node,priority);
  configuration=result;applyConfiguration();
  if(!reordered){
    await refreshCounts();
    await session.refreshAfterSettings();
  }
  return result;
},async(folderId,overrides)=>{
  await save();const result=await request<DeckConfiguration>('deckConfigSave',{folderId,overrides});
  await refreshCounts();await session.refreshAfterSettings();return result;
},()=>void window.reading.openBrowserWindow('conflict').catch(()=>{}),async(node,priority)=>{
  const reordered=await session.setPriority(node,priority);
  if(session.study&&!reordered){session.study=await request<StudySnapshot>('reviewRefresh');session.applyPresentation();}
});
const browser=new CardBrowser($('card-browser'),$('browser-rule'),$('browser-filters'),{
  onInsertMenu:(event,attachment,fileLink)=>cardMenus.showEditorInsertMenu(event,attachment,fileLink),
  onImageContext:(event,attachment)=>cardMenus.showAttachmentMenu(event,attachment),
  run:enqueue,
  beforeOpen:async()=>{await save();if(session.study)await session.stop();browserOrigin=workspaceEditor.current?.note.id||null;},
  beforeQuery:save,
  select:async id=>{if(!id)emptyWorkspace(t('没有匹配的卡片。'));},
  openWindow:id=>void request('cardWindow',{id}).catch(()=>{}),
  setEnabled:async(ids,enabled)=>{
    if(!ids.length)return;
    await save();
    const changes=await request<{id:string;before:Schedule;after:Schedule}[]>('setStudyEnabledBatch',{ids,enabled});
    if(changes.length)recordUndo({run:async applied=>{
      await save();
      await request('restoreStudyEnabledBatch',{changes});
      applied();
      await refreshCounts();
      if(browser.visible)void browser.refresh();
    }});
    await refreshCounts();
  },
  move:ids=>chooseMoveFolder(movePickerDeps,parentId=>moveGroup(ids,parentId)),
  remove:async ids=>{
    if(!ids.length)return;
    await save();
    const targets:Material[]=[];
    for(const id of ids){
      const note=await request<Material|null>('get',{id});
      if(note)targets.push(note);
    }
    if(!targets.length)return;
    const selected=new Set(targets.map(note=>note.id));
    const roots:Material[]=[];
    for(const note of targets){
      const chain=await request<TreeNode[]>('path',{id:note.id}).catch(()=>[]);
      if(chain.some(node=>node.id!==note.id&&selected.has(node.id)))continue;
      roots.push(note);
    }
    if(!roots.length)return;
    const confirmed=await ask(t('删除卡片'),'',t('删除选中的 ')+roots.length+t(' 张卡片')+
      (roots.length<targets.length?t('（其中 {0} 张是子卡片，随父级一起删除）',(targets.length-roots.length)):'')+
      t('？有冲突的卡片会写一条删除版本，两端都按删除处理。删除后可 Ctrl+Z 撤销。'));
    if(!confirmed)return;
    const removed:Array<{id:string;parentId:string|null}>=[];
    for(const note of roots){
      try{
        if(browser.hasConflict(note.id)&&!note.hasChildren)await window.reading.syncDiscardContent(note.id);
        else await request('remove',{id:note.id});
        workspaceEditor.forgetDraft(note.id);
        removed.push({id:note.id,parentId:note.parentId});
      }catch{}
    }
    if(!removed.length)return;
    recordUndo({run:async applied=>{
      await save();
      for(const item of removed)await request('trashRestore',{id:item.id});
      applied();
      await refreshAnchors();
      await tree.refresh([null]);
      await refreshCounts();
      if(session.study){session.study=await request<StudySnapshot>('reviewRefresh');await session.present();}
      if(browser.visible)void browser.refresh();
    }});
    if(workspaceEditor.current&&removed.some(item=>item.id===workspaceEditor.current?.note.id))emptyWorkspace(t('从目录树中选择卡片。'));
    await refreshAnchors();
    await tree.refresh([null]);
    await refreshCounts();
    if(session.study){session.study=await request<StudySnapshot>('reviewRefresh');await session.present();}
    await refreshRelations();
    if(browser.visible)void browser.refresh();
    message(t('已删除 {0} 张卡片，可按 Ctrl+Z 撤销。',removed.length));
  },
  saveEdit:async input=>{
    await save();
    const before=await request<Material|null>('get',{id:input.id});
    if(!before)throw Error(t('卡片已删除。'));
    const result=await request<{revision:number}>('save',input);
    if(before.content!==input.content||before.answer!==input.answer){
      recordUndo({run:async applied=>{
        await save();
        const latest=await request<Material|null>('get',{id:input.id});
        if(!latest||latest.content!==input.content||latest.answer!==input.answer||
          browser.hasUnsavedEdit(input.id,input.content,input.answer))throw Error(t('正文已变化，请先处理未保存的编辑。'));
        await request('save',{id:input.id,revision:latest.revision,content:before.content,answer:before.answer});
        applied();
        workspaceEditor.forgetDraft(input.id);
        if(workspaceEditor.current?.note.id===input.id)await open(input.id,undefined,true);
        await browser.reloadEdit(input.id);
        void browser.refresh();
        await refreshCounts();
      }});
    }
    workspaceEditor.forgetDraft(input.id);
    if(workspaceEditor.current?.note.id===input.id)await open(input.id,undefined,true);
    return result;
  },
  context:(row,event)=>void enqueue(async()=>{
    await save();
    if(row.deletedAt){browserTrashContext(row,event);return;}
    const note=await request<Material>('get',{id:row.id});
    if(note)context(note,event,true,browser.hasConflict(row.id)?[['冲突文件…',()=>void browser.openConflict(row.id)]]:[]);
  }),
  info:id=>void openCardInfo(id),
  contentChanged:async id=>{
    workspaceEditor.forgetDraft(id);
    if(workspaceEditor.current?.note.id===id)await open(id,undefined,true);
    await refreshCounts();
  },
  closed:async()=>{if(soloBrowser){window.reading.closeCardWindow();return;}if(!workspaceEditor.current&&browserOrigin&&await request('get',{id:browserOrigin}))await open(browserOrigin);browserOrigin=null;},
  closeLabel:soloBrowser?t('关闭窗口'):t('回到编辑'),
  visibility:visible=>{document.body.classList.toggle('browser-open',visible);$('open-browser').classList.toggle('is-active',visible);$('open-browser').setAttribute('aria-pressed',String(visible));applyDirectory();},
});
const cardMenus=mountCardMenus({
  request,enqueue,save,message,
  currentDraft:()=>workspaceEditor.current,
  recordUndo,
  browser,
  tree:{refresh:(ids,extra)=>tree.refresh(ids,extra),reveal:id=>tree.reveal(id)},
  createMemoryChild,
  relationsPanel:{openPicker:(id,kind)=>relationsPanel.openPicker(id,kind)},
  openCardInfo,
  refreshAfterLink,
  refreshOcclusionViews,
});
window.reading.onNodeRemoved((parentId,destinationId)=>void enqueue(async()=>{
  if(soloWindow)return;
  const currentId=workspaceEditor.current?.note.id;
  const currentRemoved=!!currentId&&!await request('get',{id:currentId});
  if(currentRemoved){
    workspaceEditor.forgetDraft(currentId);
    if(session.study)workspaceEditor.clear();
    else emptyWorkspace(t('从目录树中选择卡片。'));
  }
  await tree.refresh([parentId,destinationId]);
  const previous=session.study?.item?.id;
  if(session.study){
    session.study=await request<StudySnapshot>('reviewRefresh');
    if(currentRemoved||session.study.item?.id!==previous){
      await session.present();
      return;
    }
    session.applyPresentation();
  }
  await refreshAnchors();
  await refreshRelations();
  await refreshCounts();
  if(browser.visible)void browser.refresh();
}));
window.reading.onCardSaved(saved=>{
  const draft=workspaceEditor.current;
  if(!draft||draft.note.id!==saved.id||!saved.documents||isDirty(draft))return;
  draft.note={...draft.note,revision:saved.revision,content:saved.content,answer:saved.answer,documents:saved.documents};
  draft.content=saved.content;draft.answer=saved.answer;
  draft.savedContent=saved.content;draft.savedAnswer=saved.answer;
  draft.documents=saved.documents;
  const editors=workspaceEditor.editors;
  try{
    const question=editors?.question;
    if(question)question.restoreDocument(saved.documents.content,question.view.state.selection.main.head);
    const answer=editors?.answer;
    if(answer)answer.restoreDocument(saved.documents.answer,answer.view.state.selection.main.head);
  }catch{}
  void refreshAnchors();
});
window.reading.onSyncedContent((applied,parentId,nodeId)=>void enqueue(async()=>{
  if(soloCard||soloWindow)return;
  if(applied){
    if(parentId)await tree.refresh([parentId]);else await tree.reset();
    if(nodeId){const created=await request<Material|null>('get',{id:nodeId});if(created)recordCreation(created);}
    await refreshCounts();await refreshRelations();
  }
  else{
    configuration=await request<Configuration>('configGet');
    applyConfiguration();
    await refreshCounts();
  }
  if(browser.visible)void browser.refresh();
}));
function applyDirectory(){
  document.body.classList.toggle('directory-collapsed',directoryCollapsed);
  const collapsed=directoryCollapsed||browser.visible;
  const button=$('toggle-directory');button.setAttribute('aria-expanded',String(!collapsed));button.setAttribute('aria-label',collapsed?t('展开目录树'):t('收起目录树'));setIcon(button,collapsed?'panel-right-open':'panel-right-close');
}
function toggleDirectory(){
  if(browser.visible){void browser.close().then(()=>{directoryCollapsed=false;applyDirectory();void request('settingSet',{key:'directoryCollapsed',value:false});});return;}
  directoryCollapsed=!directoryCollapsed;applyDirectory();void request('settingSet',{key:'directoryCollapsed',value:directoryCollapsed});
}
function hideStudyMenu(){$('study-more-menu').hidden=true;$('study-more').setAttribute('aria-expanded','false');}
function applyConfiguration(){fontSize=configuration.settings.fontSize;document.documentElement.style.setProperty('--text-size',fontSize+'px');document.documentElement.dataset.theme='dark';applyCustomCss(configuration.settings.customCss);}
function applyCustomCss(css:string|undefined){
  const text=(css||'').trim();
  let style=document.getElementById('custom-css') as HTMLStyleElement|null;
  if(!text){style?.remove();return;}
  if(!style){style=document.createElement('style');style.id='custom-css';document.head.append(style);}
  style.textContent=text;
}
async function openPreferences(tab:PreferenceTab|'settings'){await enqueue(save);preferences.open(tab==='settings'?'general':tab,configuration,tree.selectedNode()||workspaceEditor.current?.note||null);}
async function openDeckSettings(folderId:string){
  await enqueue(save);
  const [deck,node]=await Promise.all([request<DeckConfiguration>('deckConfig',{folderId}),request<TreeNode|null>('get',{id:folderId})]);
  if(node)preferences.openDeck(deck,configuration,node);
}
const focusedDeck=()=>activeFolderId||undefined;
$('toggle-review').onclick=()=>void enqueue(()=>session.toggle('cards',focusedDeck()));
$('toggle-reading').onclick=()=>void enqueue(()=>session.toggle('reading',focusedDeck()));
$('toggle-directory').onclick=toggleDirectory;
$('open-browser').onclick=()=>void window.reading.openBrowserWindow(undefined,tree.selectedNode()?.id||workspaceEditor.current?.note.id||null).catch(()=>{});
$('new-window').onclick=()=>window.reading.windowAction('new');
$('open-add-card').onclick=()=>void window.reading.openAddCardWindow(activeFolderId||workspaceEditor.current?.note.folderId||null).catch(()=>{});
$('open-statistics').onclick=()=>void openStatistics(focusedDeck());
$('open-trash').onclick=()=>void trash.open();
$('open-settings').onclick=()=>void openPreferences('settings');
$('open-shortcuts').onclick=()=>void openPreferences('shortcuts');

function flashCardNotice(text:string):void{
  const existing=document.getElementById('card-notice-flash');
  if(existing)existing.remove();
  const notice=document.createElement('div');
  notice.id='card-notice-flash';notice.className='card-notice-flash';notice.textContent=text;
  document.body.append(notice);
  setTimeout(()=>notice.remove(),3200);
}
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
$('study-browse').onclick=()=>{hideStudyMenu();void window.reading.openBrowserWindow(undefined,workspaceEditor.current?.note.id||null).catch(()=>{});};
for(const button of $('highlight-controls').querySelectorAll<HTMLButtonElement>('button'))button.onclick=()=>{
  if(!workspaceEditor.current)return;const key=button.dataset.highlight;
  if(key==='all'){const value=!Object.values(highlights).every(Boolean);highlights={extract:value,cloze:value,topic:value,related:value};}
  else highlights={...highlights,[key as HighlightKey]:!highlights[key as HighlightKey]};
  workspaceEditor.editors?.question.setHighlights(highlights);workspaceEditor.editors?.answer?.setHighlights(highlights);session.renderControls();void request('settingSet',{key:'highlights:'+workspaceEditor.current.note.id,value:highlights});
};
function applyDirectoryTypes(){updateTreeFilters($('directory-filters'),directoryTypes);}
bindTreeFilters($('directory-filters'),type=>void enqueue(async()=>{
  directoryTypes=directoryTypes.includes(type)?directoryTypes.filter(value=>value!==type):[...directoryTypes,type];
  applyDirectoryTypes();await tree.setTypes(directoryTypes);await request('settingSet',{key:'directoryTypes',value:directoryTypes});
}));
setInterval(()=>{
  if(document.hidden||document.querySelector('dialog[open]')||session.busy)return;
  void enqueue(async()=>{await refreshCounts();if(session.study&&!session.study.item){session.study=await request<StudySnapshot>('reviewRefresh');if(session.study.item)await session.present();else session.renderControls();}});
},15000);

mountSyncIndicator({
  read:()=>window.reading.syncStatus(true),
  openSettings:()=>void openPreferences('sync'),
  notify:message,
});

void enqueue(async()=>{
  configuration=await request<Configuration>('configGet');applyConfiguration();
  await loadContextMenus().catch(()=>{});
  if(await mountSoloWindow(windowFlags,{request,enqueue,message,closeWindow:()=>window.reading.closeCardWindow(),browser})){
    performance.mark('reading-ready');
    return;
  }
  directoryCollapsed=!!await request('settingGet',{key:'directoryCollapsed'});applyDirectory();
  const [size,theme,width,dbLast,localLast]=await Promise.all([
    request<number>('settingGet',{key:'fontSize'}),request<string>('settingGet',{key:'theme'}),
    request<number>('settingGet',{key:'sidebarWidth'}),request<string>('settingGet',{key:'lastNode'}),
    window.reading.uiStateGet('lastNode').catch(()=>null),
  ]);
  const last=typeof localLast==='string'&&localLast?localLast:dbLast;
  if(typeof last==='string'&&last)void window.reading.uiStateSet('lastNode',last).catch(()=>{});
  if(size){fontSize=Math.max(10,Math.min(48,size));document.documentElement.style.setProperty('--text-size',fontSize+'px');}
  document.documentElement.dataset.theme='dark';
  void theme;
  if(width)document.documentElement.style.setProperty('--sidebar-width',width+'px');
  const savedTypes=await request('settingGet',{key:'directoryTypes'});directoryTypes=Array.isArray(savedTypes)?savedTypes.filter(type=>['topic','material','cloze'].includes(type)):[];
  applyDirectoryTypes();await tree.setTypes(directoryTypes);
  await refreshCounts();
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
