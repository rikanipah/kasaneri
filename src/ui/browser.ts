import {t} from '../core/i18n';
import type {NodeKind,CatalogQuery,CatalogStatus,CardPickOptions,CatalogTreeBranch,CatalogTreeNode,TreeNode,FolderInfo,SyncConflictItem,Material} from '../core/model';
import {icon} from './icons';
import {DirectoryTree,type TreeActions} from './tree';
import {StatisticsDialog} from './statistics';
import {showSyncConflicts,type ConflictGroup} from './sync-conflicts';
interface BrowserActions {
  run:(task:()=>Promise<void>)=>Promise<void>;
  beforeOpen:()=>Promise<void>;
  beforeQuery:()=>Promise<void>;
  openWindow:(id:string)=>void;
  setEnabled:(ids:string[],enabled:boolean)=>Promise<void>;
  move:(ids:string[])=>Promise<void>;
  moveTree:TreeActions['move'];
  moveAsParent:TreeActions['moveAsParent'];
  remove:(ids:string[])=>Promise<void>;
  context:(row:{id:string;kind:TreeNode['kind'];deletedAt:string|null},event:MouseEvent)=>void;
  contentChanged:(id:string)=>Promise<void>;
  closed:()=>Promise<void>;
  visibility:(visible:boolean)=>void;
  closeLabel?:string;
}
function toggleSet<T>(set:Set<T>,value:T){if(set.has(value))set.delete(value);else set.add(value);}
export class CardBrowser {
  visible=false;
  private pickOptions:CardPickOptions|null=null;
  private activeId:string|null=null;
  private selectedIds=new Set<string>();
  private infoId:string|null=null;
  private total=0;
  private sequence=0;
  private ratio=42;
  private folderId:string|null=null;
  private kinds=new Set<NonNullable<CatalogQuery['kinds']>[number]>();
  private statuses=new Set<CatalogStatus>();
  private folders:FolderInfo[]=[];
  private expandedDecks=new Set<string>();
  private groupOpen:Record<string,boolean>={folder:true,kind:false,status:false};
  private conflicts=new Map<string,SyncConflictItem[]>();
  private folderCounts:Record<string,{new:number;learning:number;review:number}>={};
  private groups=new Map<string|null,CatalogTreeNode[]>();
  private nodes=new Map<string,CatalogTreeNode>();
  private parents=new Map<string,string|null>();
  private readonly title:HTMLElement;
  private readonly cardTree:DirectoryTree;
  private readonly information:StatisticsDialog;
  constructor(private host:HTMLElement,private rule:HTMLElement,private filters:HTMLElement,private actions:BrowserActions){
    host.innerHTML=`
      <div class="browser-toolbar"><input id="browser-query" type="search" autocomplete="off" aria-label="${t('搜索卡片')}" placeholder="${t('搜索标题、正文或答案…（回车搜索；@Z 主题 / @J 检测 / @T 提取 / @B 标签）')}"><button id="browser-expand" type="button"></button></div>
      <div class="browser-body"><div id="browser-card-tree" role="tree" aria-label="${t('卡片列表')}"></div>
        <div id="browser-info-rule" role="separator" aria-orientation="vertical" tabindex="0"></div>
        <aside id="browser-information" aria-label="${t('卡片信息')}"></aside></div>
      <div class="browser-footer"><button id="browser-refresh">${t('刷新')}</button><button id="browser-add">${t('添加卡片')}</button>
        <button id="browser-enabled" disabled>${t('暂停')}</button><button id="browser-resume" hidden>${t('加入 / 恢复')}</button>
        <button id="browser-move" disabled>${t('移至…')}</button><button id="browser-delete" class="danger" disabled>${t('删除')}</button>
        <span id="browser-selection" class="browser-hint" aria-live="polite"></span></div>`;
    this.title=document.createElement('div');this.title.id='browser-title';
    if(new URLSearchParams(location.search).get('browser')==='1')document.getElementById('topbar')?.prepend(this.title);
    this.information=new StatisticsDialog((action,payload)=>window.reading.request(action,payload),()=>{
      if(this.activeId)void this.actions.contentChanged(this.activeId);
      void this.refresh();
    },this.element('browser-information'));
    this.cardTree=new DirectoryTree(this.element('browser-card-tree'),{
      select:()=>this.selectionChanged(),
      context:(node,event)=>{if(node)this.actions.context({id:node.id,kind:node.kind,deletedAt:this.nodes.get(node.id)?.deletedAt??null},event);},
      move:this.actions.moveTree,moveAsParent:this.actions.moveAsParent,
      rename:node=>this.actions.openWindow(node.id),deselect:()=>this.selectionChanged(),
    },this.element('browser-expand') as HTMLButtonElement,{
      request:async(action,payload)=>{
        if(action==='children')return {items:this.groups.get(payload.parentId??null)??[],cursor:null};
        if(action==='directoryBranches')return [...this.groups].map(([parentId,items])=>({parentId,items}));
        if(action==='directoryPath'){
          const result:TreeNode[]=[],seen=new Set<string>();
          for(let id:string|null=payload.id;id&&this.nodes.has(id);id=this.parents.get(id)??null){
            if(seen.has(id))throw Error(t('目录包含循环关系。'));seen.add(id);result.unshift(this.nodes.get(id)!);
          }
          return result;
        }
        throw Error(t('无效请求。'));
      },
      open:node=>{if(!this.nodes.get(node.id)?.deletedAt)this.actions.openWindow(node.id);},
      selectionChanged:()=>this.selectionChanged(),parentFor:node=>this.parents.get(node.id)??null,
    });
    this.element('browser-expand').onclick=()=>void this.actions.run(async()=>{
      if(this.cardTree.hasExpandedBranches())this.cardTree.collapseAll();else await this.cardTree.expandAll();
    });
    const query=this.element('browser-query') as HTMLInputElement;
    query.onkeydown=event=>{if(event.key==='Enter'&&!event.isComposing){event.preventDefault();void this.refresh();}};
    query.oninput=event=>{if(!(event as InputEvent).isComposing&&!query.value)void this.refresh();};
    this.element('browser-refresh').onclick=()=>void this.refresh();
    this.element('browser-add').onclick=()=>void window.reading.openAddCardWindow(this.selectedCards()[0]?.folderId??this.folderId);
    this.element('browser-enabled').onclick=()=>void this.actions.run(async()=>{
      const nodes=this.selectedCards();
      if(nodes.length)await this.actions.setEnabled(nodes.map(node=>node.id),nodes.length===1?!this.enabled(nodes[0]):false);
      await this.reload();
    });
    this.element('browser-resume').onclick=()=>void this.actions.run(async()=>{
      await this.actions.setEnabled(this.selectedCards().map(node=>node.id),true);await this.reload();
    });
    this.element('browser-move').onclick=()=>void this.actions.run(async()=>{
      const ids=this.selectedCards().map(node=>node.id);if(ids.length)await this.actions.move(ids);
    });
    this.element('browser-delete').onclick=()=>void this.actions.run(async()=>{
      const ids=this.selectedCards().filter(node=>!this.nodes.get(node.id)?.deletedAt).map(node=>node.id);if(ids.length)await this.actions.remove(ids);
    });
    this.bindResize();
  }

  private element(id:string){return this.host.querySelector<HTMLElement>('#'+id)!;}
  private bindResize(){
    this.rule.onpointerdown=event=>{
      if(event.button!==0)return;event.preventDefault();this.rule.setPointerCapture(event.pointerId);
      const body=this.host.parentElement!.getBoundingClientRect();
      this.rule.onpointermove=pointer=>{
        this.ratio=Math.max(22,Math.min(65,((pointer.clientY-body.top)/body.height)*100));this.applyRatio();
      };
      this.rule.onpointerup=()=>{this.rule.onpointermove=null;this.rule.onpointerup=null;void window.reading.request('settingSet',{key:'browserSplit',value:this.ratio});};
    };
    const separator=this.element('browser-info-rule');
    separator.onpointerdown=event=>{
      if(event.button!==0)return;event.preventDefault();separator.setPointerCapture(event.pointerId);
      const body=this.host.querySelector('.browser-body')!.getBoundingClientRect();
      const apply=(x:number)=>this.host.style.setProperty('--browser-editor-width',Math.round(Math.max(280,Math.min(body.width*.72,body.right-x)))+'px');
      separator.onpointermove=pointer=>apply(pointer.clientX);
      const finish=()=>{
        separator.onpointermove=null;separator.onpointerup=null;separator.onpointercancel=null;
        void window.reading.request('settingSet',{key:'browserEditorWidth',value:this.element('browser-information').getBoundingClientRect().width});
      };
      separator.onpointerup=finish;separator.onpointercancel=finish;
    };
  }
  private applyRatio(){this.host.style.flexBasis=this.ratio+'%';this.rule.setAttribute('aria-valuenow',String(Math.round(this.ratio)));}
  private selectedCards(){return [...this.selectedIds].map(id=>this.nodes.get(id)).filter((node):node is CatalogTreeNode=>!!node&&!this.nodes.get(node.id)?.deletedAt);}
  private enabled(node:CatalogTreeNode){return node.kind==='cloze'?node.reviewEnabled:node.pushEnabled;}
  private selectionChanged(){
    const previous=this.activeId;
    this.selectedIds=new Set(this.cardTree.selectionIds());this.activeId=this.cardTree.selectedNode()?.id??null;
    this.highlight();
    if(this.activeId!==previous)void this.showInformation();
  }
  private async showInformation(){
    const id=this.activeId,pane=this.element('browser-information');
    const scroll=this.infoId===id?pane.scrollTop:0;this.infoId=id;
    this.information.clear();
    if(id&&this.nodes.has(id)&&!this.nodes.get(id)?.deletedAt)await this.information.openCard(id);
    if(this.activeId===id)pane.scrollTop=scroll;
  }
  private highlight(){
    const nodes=this.selectedCards(),multi=nodes.length>1;
    const enabled=this.element('browser-enabled') as HTMLButtonElement;
    enabled.disabled=!nodes.length||(nodes.length===1&&!this.enabled(nodes[0])&&nodes[0].kind==='cloze'&&!nodes[0].reviewReady);
    enabled.textContent=multi?t('暂停 / 搁置'):nodes[0]?.kind==='cloze'?(this.enabled(nodes[0])?t('暂停复习'):t('加入复习')):(nodes[0]&&this.enabled(nodes[0])?t('搁置'):t('恢复待办'));
    const resume=this.element('browser-resume') as HTMLButtonElement;resume.hidden=!multi;resume.disabled=!nodes.some(node=>!this.enabled(node))||nodes.some(node=>!this.enabled(node)&&node.kind==='cloze'&&!node.reviewReady);
    (this.element('browser-move') as HTMLButtonElement).disabled=!nodes.length;
    (this.element('browser-delete') as HTMLButtonElement).disabled=!nodes.length;
    const text=this.selectedIds.size?t('浏览卡片（共 {0} 张 · 已选 {1} 张）',this.total,this.selectedIds.size):t('浏览卡片（共 {0} 张）',this.total);
    this.title.textContent=text;if(this.title.isConnected)document.title=text;
    const footer=this.element('browser-selection');footer.replaceChildren();
    if(this.selectedIds.size){
      const confirm=document.createElement('button');confirm.textContent=t('确定');confirm.type='button';
      confirm.disabled=!!this.pickOptions&&this.selectedIds.size!==1;
      confirm.onclick=()=>void this.actions.run(()=>this.finishSelection(true));
      const cancel=document.createElement('button');cancel.textContent=t('取消');cancel.type='button';
      cancel.onclick=()=>void this.actions.run(()=>this.finishSelection(false));
      footer.append(confirm,cancel);
    }
  }
  private async finishSelection(confirm:boolean){
    if(this.pickOptions){
      if(confirm&&this.selectedIds.size!==1)return;
      await window.reading.finishCardSelection(confirm?this.activeId:null);
    }
    this.hide();await this.actions.closed();
  }
  private queryInput():CatalogQuery{
    return {query:(this.element('browser-query') as HTMLInputElement).value,folderId:this.folderId,kinds:[...this.kinds],statuses:[...this.statuses],
      ...(this.pickOptions?{pick:this.pickOptions}:{}),...(this.statuses.has('conflict')?{conflictIds:[...this.conflicts.keys()]}:{})};
  }
  private async reload(expandOnOpen=false){
    if(!this.visible)return;
    await this.actions.beforeQuery();
    const sequence=++this.sequence,branches=await window.reading.request<CatalogTreeBranch[]>('catalogTree',this.queryInput());
    if(sequence!==this.sequence||!this.visible)return;
    const previous=this.activeId;
    this.groups=new Map(branches.map(branch=>[branch.parentId,branch.items]));
    this.nodes.clear();this.parents.clear();
    for(const branch of branches)for(const node of branch.items){this.nodes.set(node.id,node);this.parents.set(node.id,branch.parentId);}
    this.total=this.nodes.size;
    if(previous&&!this.nodes.has(previous))this.cardTree.clearSelection();
    if(expandOnOpen)await this.cardTree.expandAll();
    else await this.cardTree.reset();
    const target=previous&&this.nodes.has(previous)?previous:this.groups.get(null)?.[0]?.id;
    if(target){await this.cardTree.reveal(target);this.cardTree.selectNode(target);}
    else this.cardTree.clearSelection();
    this.selectedIds=new Set(this.cardTree.selectionIds());this.activeId=target??null;
    this.highlight();await this.showInformation();
  }
  open(status?:'conflict',initialId?:string|null){return this.actions.run(async()=>{
    await this.actions.beforeOpen();
    this.visible=true;this.host.hidden=false;this.rule.hidden=false;this.filters.hidden=false;this.actions.visibility(true);
    this.pickOptions=await window.reading.cardPickerOptions();
    const [folders,layout,ratio,width,counts]=await Promise.all([
      window.reading.request<FolderInfo[]>('folders'),window.reading.request<any>('settingGet',{key:'browserFilterLayout'}),
      window.reading.request<number>('settingGet',{key:'browserSplit'}),window.reading.request<number>('settingGet',{key:'browserEditorWidth'}),
      window.reading.request<any>('folderCounts'),
    ]);
    this.folders=folders;this.folderCounts=counts;
    if(layout){this.groupOpen={...this.groupOpen,...layout.groups};this.expandedDecks=new Set(layout.decks??[]);}
    if(ratio)this.ratio=Math.max(22,Math.min(65,ratio));this.applyRatio();
    if(width>=280)this.host.style.setProperty('--browser-editor-width',Math.round(width)+'px');
    if(this.pickOptions){this.folderId=null;this.kinds.clear();this.statuses.clear();}
    else if(status==='conflict'){this.folderId=null;this.kinds.clear();this.statuses=new Set(['conflict']);}
    if(!folders.some(folder=>folder.id===this.folderId))this.folderId=null;
    this.renderFilters(folders);
    await this.loadConflicts().catch(()=>{});
    await this.reload(true);
    if(initialId&&this.nodes.has(initialId)){
      await this.cardTree.reveal(initialId);this.activeId=initialId;this.selectedIds=new Set([initialId]);this.highlight();await this.showInformation();
    }
    (this.element('browser-query') as HTMLInputElement).focus();
  });}
  close(){return this.actions.run(async()=>{await this.actions.beforeQuery();this.hide();await this.actions.closed();});}
  hide(){this.visible=false;this.sequence++;this.information.clear();this.host.hidden=true;this.rule.hidden=true;this.filters.hidden=true;this.actions.visibility(false);}
  toggle(){return this.visible?this.close():this.open();}
  refresh(){return this.actions.run(async()=>{await this.loadConflicts().catch(()=>{});await this.reload();});}
  async flushEdit():Promise<void>{}
  hasUnsavedEdit(_id:string,_content:string,_answer:string):boolean{return false;}
  async reloadEdit(id:string){if(this.visible&&this.activeId===id)await this.showInformation();}
  filterFolder(id:string){this.folderId=id;this.highlightFilters();void this.refresh();}
  markActive(id:string,_folderId?:string|null){if(!this.visible||!this.nodes.has(id))return;void this.cardTree.reveal(id).then(()=>this.selectionChanged());}
  hasConflict(id:string):boolean{return Boolean(this.conflicts.get(id)?.length);}
  private renderFilters(folders:FolderInfo[]){
    this.filters.replaceChildren();
    const persist=()=>void window.reading.request('settingSet',{key:'browserFilterLayout',value:{groups:this.groupOpen,decks:[...this.expandedDecks]}});
    const section=(text:string,key:string)=>{
      const details=document.createElement('details');details.className='browser-filter-section';details.dataset.section=key;details.open=!!this.groupOpen[key];
      const heading=document.createElement('summary');heading.textContent=text;const content=document.createElement('div');details.append(heading,content);this.filters.append(details);
      details.ontoggle=event=>{if(event.target!==details)return;this.groupOpen[key]=details.open;persist();};return content;
    };
    const choice=(host:HTMLElement,label:string,group:'folder'|'kind'|'status',value:string)=>{
      const button=document.createElement('button');button.dataset.group=group;button.dataset.value=value;
      if(group==='folder')button.innerHTML=icon('folder');
      if(group==='status'&&value){const dot=document.createElement('i');dot.className='state-dot state-'+value;dot.setAttribute('aria-hidden','true');button.append(dot);}
      const text=document.createElement('span');text.textContent=label;button.append(text);button.title=label;
      button.onclick=event=>{event.preventDefault();event.stopPropagation();
        if(group==='folder')this.folderId=value||null;
        else if(group==='kind')toggleSet(this.kinds,value as NodeKind);
        else toggleSet(this.statuses,value as CatalogStatus);
        this.highlightFilters();void this.refresh();};
      if(group==='folder'&&value){
        const counts=this.folderCounts[value],due=(counts?.new||0)+(counts?.learning||0)+(counts?.review||0);
        const badge=document.createElement('span');badge.className='browser-filter-count';badge.textContent=due?String(due):'';
        button.append(badge);
      }
      host.append(button);return button;
    };
    const deckHost=section(t('牌组'),'folder');choice(deckHost,t('全部牌组'),'folder','');
    const children=new Map<string|null,FolderInfo[]>();for(const folder of folders){const list=children.get(folder.parentId)||[];list.push(folder);children.set(folder.parentId,list);}
    const stack=(children.get(null)||[]).slice().reverse().map(node=>({node,host:deckHost}));
    while(stack.length){const {node,host}=stack.pop()!,sub=children.get(node.id)||[];
      if(sub.length){const details=document.createElement('details');details.className='browser-deck';details.dataset.deck=node.id;details.open=this.expandedDecks.has(node.id);
        const summary=document.createElement('summary'),content=document.createElement('div');content.className='browser-deck-children';choice(summary,node.title,'folder',node.id);details.append(summary,content);host.append(details);
        details.ontoggle=event=>{if(event.target!==details)return;if(details.open)this.expandedDecks.add(node.id);else this.expandedDecks.delete(node.id);persist();};
        for(const child of sub.slice().reverse())stack.push({node:child,host:content});
      }else choice(host,node.title,'folder',node.id);
    }
    const kindHost=section(t('卡片类型'),'kind');for(const [value,label] of [['topic',t('主题')],['material',t('提取')],['cloze',t('检测卡')]])choice(kindHost,label,'kind',value);
    const statusHost=section(t('学习状态'),'status');for(const [value,label] of [['new',t('新卡')],['learning',t('学习中')],['due',t('已到期')],['review',t('复习')],['hold',t('留存判定')],['buried',t('已搁置')],['suspended',t('待办暂停')],['push',t('待办中')],['leech',t('难记（leech）')],['empty',t('未完成')],['conflict',t('冲突文件')]])choice(statusHost,label,'status',value);
    this.highlightFilters();
  }
  private highlightFilters(){for(const button of this.filters.querySelectorAll<HTMLButtonElement>('button')){
    const group=button.dataset.group,value=button.dataset.value??'';
    const active=group==='folder'?(this.folderId===null?value==='':this.folderId===value)
      :group==='kind'?this.kinds.has(value as NodeKind):this.statuses.has(value as CatalogStatus);
    button.classList.toggle('is-active',active);button.setAttribute('aria-pressed',String(active));
    button.classList.remove('is-current');
  }}

  private async loadConflicts(){
    const {items}=await window.reading.syncConflicts();
    const conflicts=new Map<string,SyncConflictItem[]>();
    for(const item of items){
      const list=conflicts.get(item.nodeId);
      if(list)list.push(item);else conflicts.set(item.nodeId,[item]);
    }
    this.conflicts=conflicts;
  }
  private async conflictGroups():Promise<ConflictGroup[]>{
    const groups:ConflictGroup[]=[];
    for(const [nodeId,items] of this.conflicts){
      const row=this.nodes.get(nodeId);
      let title=row?.title||'';
      if(!title){
        const content=items.find(item=>item.kind==='content');
        title=content?.kind==='content'?(content.versions.map(version=>version.value?.title).find(Boolean)||''):'';
      }
      if(!title){
        const note=await window.reading.request<Material|null>('get',{id:nodeId}).catch(()=>null);
        title=note?.title||'';
      }
      groups.push({nodeId,title:title||nodeId,items});
    }
    return groups;
  }
  async openConflict(id:string):Promise<void>{
    if(!this.conflicts.get(id)?.length)return;
    const groups=await this.conflictGroups();
    if(!groups.length)return;
    const start=Math.max(0,groups.findIndex(group=>group.nodeId===id));
    showSyncConflicts(groups,start,{
      chooseContent:async(item,selected)=>{
        await this.actions.beforeQuery();
        const result=await window.reading.syncChooseContent(item.nodeId,item.versions.map(version=>version.id),selected);
        if(result.status==='applied'){
          await this.actions.contentChanged(item.nodeId);
          await this.reloadEdit(item.nodeId);
        }
        return result;
      },
      discard:nodeId=>window.reading.syncDiscardContent(nodeId),
      reload:async()=>{await this.loadConflicts();return this.conflictGroups();},
      refresh:()=>this.refresh(),
    });
  }

}
