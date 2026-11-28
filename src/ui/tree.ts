import { t } from '../core/i18n';
import type { ChildrenPage,DirectoryBranch, TreeNode,FolderCounts } from '../core/model';
import {setIcon} from './icons';
import { sortTreeRows,TreeSelection,updateTreeToggle,type TreeSort,type TreeType } from './tree-controls';

interface Branch {items:TreeNode[];cursor:ChildrenPage['cursor'];loaded:boolean;loading:boolean}
interface Row {node:TreeNode|null;parentId:string|null;depth:number;last:boolean;ancestors:boolean[];more?:boolean}
export interface TreeActions {
  select:(node:TreeNode)=>void;
  context:(node:TreeNode|null,event:MouseEvent)=>void;
  move:(nodes:TreeNode[],parentId:string|null,peerId?:string,allowCardParent?:boolean,afterPeer?:boolean)=>void;
  rename:(node:TreeNode)=>void;
  deselect?:()=>void;
}

export class DirectoryTree {
  private cache=new Map<string,Branch>();
  private expanded=new Set<string>();
  private flattened:Row[]=[];
  private spacer:HTMLDivElement;
  private layer:HTMLDivElement;
  private readonly selection=new TreeSelection();
  private pendingFrame=0;
  private dragged:TreeNode[]=[];
  private pointer:{x:number;y:number;node:TreeNode;dragging:boolean;pointerId:number}|null=null;
  private rendered=new Map<string,{element:HTMLElement;signature:string}>();
  private counts:Record<string,FolderCounts>={};
  private topSticky=document.createElement('div');
  private bottomSticky=document.createElement('div');
  private indexByNode=new Map<string,number>();
  private branchEnds=new Map<string,number>();
  private types:TreeType[]=[];
  private sort:TreeSort='position';
  private generation=0;
  private static readonly doubleClickDelay=600;
  private lastClick:{id:string;at:number}={id:'',at:0};
  private lastToggle:{id:string;at:number}={id:'',at:0};
  readonly rowHeight=28;
  readonly nodes=new Map<string,TreeNode>();

  constructor(readonly host:HTMLElement,readonly actions:TreeActions,private readonly expandButton:HTMLButtonElement){
    this.spacer=document.createElement('div');this.spacer.className='tree-spacer';
    this.layer=document.createElement('div');this.layer.className='tree-layer';
    host.append(this.spacer,this.layer);
    this.topSticky.className='tree-sticky tree-sticky-top';this.bottomSticky.className='tree-sticky tree-sticky-bottom';
    host.parentElement!.append(this.topSticky,this.bottomSticky);
    const scrollFromSticky=(event:WheelEvent)=>{
      if(event.ctrlKey||!event.deltaY)return;
      const unit=event.deltaMode===WheelEvent.DOM_DELTA_LINE?this.rowHeight:
        event.deltaMode===WheelEvent.DOM_DELTA_PAGE?host.clientHeight:1;
      event.preventDefault();
      host.scrollTop+=event.deltaY*unit;
    };
    this.topSticky.addEventListener('wheel',scrollFromSticky,{passive:false});
    this.bottomSticky.addEventListener('wheel',scrollFromSticky,{passive:false});
    host.addEventListener('scroll',()=>{
      if(!this.pendingFrame)this.pendingFrame=requestAnimationFrame(()=>{this.pendingFrame=0;this.render();});
    });
    host.addEventListener('click',event=>{
      if((event.target as HTMLElement).closest('.tree-row'))return;
      this.clearSelection();
    });
    const clickRow=(event:MouseEvent)=>{
      const target=event.target as HTMLElement;
      if(target.closest('.tree-toggle'))return;
      const row=target.closest('.tree-row') as HTMLElement|null;
      const node=row?.dataset.id?this.nodes.get(row.dataset.id):undefined;
      if(node)this.rowClick(node,event);
    };
    this.layer.addEventListener('click',clickRow);
    this.topSticky.addEventListener('click',clickRow);
    this.bottomSticky.addEventListener('click',clickRow);
    host.oncontextmenu=event=>{
      if((event.target as HTMLElement).closest('.tree-row'))return;
      event.preventDefault();actions.context(null,event);
    };
    document.addEventListener('pointermove',event=>this.dragMove(event));
    document.addEventListener('pointerup',event=>this.dragEnd(event));
    document.addEventListener('pointercancel',()=>this.dragCancel());
    new ResizeObserver(()=>this.render()).observe(host);
  }

  private key(parentId:string|null):string{return parentId||'$root';}

  async initialize():Promise<void>{await this.load(null);this.flatten();}
  selectedNode():TreeNode|null{return this.selection.anchor?this.nodes.get(this.selection.anchor)||null:null;}
  selectNode(id:string):void{
    if(this.selection.anchor!==id)this.selection.select(id);
    this.render();
  }
  clearSelection():void{
    this.selection.select(null);
    this.lastClick={id:'',at:0};
    this.render();
    this.actions.deselect?.();
  }
  draggedCards():TreeNode[]{return this.dragged.filter(node=>node.kind!=='folder');}
  selectedForMove(node:TreeNode):TreeNode[]{
    if(!this.selection.includes(node.id))return [node];
    return this.flattened.flatMap(({node})=>node&&this.selection.includes(node.id)?[node]:[]);
  }
  selectMany(ids:string[]):void{this.selection.selectMany(ids);this.render();}
  hasExpandedBranches():boolean{
    return this.flattened.some(({node})=>node!==null&&this.expanded.has(node.id));
  }
  setCounts(counts:Record<string,FolderCounts>):void{this.counts=counts;this.render();}
  setSort(sort:TreeSort):void{this.sort=sort;this.flatten();}
  async setTypes(types:TreeType[]):Promise<void>{
    this.types=[...new Set(types.filter(type=>['topic','material','cloze'].includes(type)))];
    await this.reset();
  }
  async reset():Promise<void>{
    this.generation++;
    if(this.expanded.size){
      if(!await this.loadAllBranches())return;
    }else{
      this.cache.clear();
      this.nodes.clear();
      await this.load(null);
    }
    this.flatten();if(this.selection.anchor)await this.reveal(this.selection.anchor);
  }

  async expandAll():Promise<void>{
    if(!await this.loadAllBranches())return;
    for(const node of this.nodes.values()){
      if(node.hasChildren)this.expanded.add(node.id);
    }
    this.flatten();
  }

  collapseAll():void{
    this.expanded.clear();
    this.flatten();
  }

  private async loadAllBranches():Promise<boolean>{
    const generation=this.generation;
    const branches=await window.reading.request<DirectoryBranch[]>('directoryBranches',{types:this.types});
    if(generation!==this.generation)return false;
    this.generation++;
    this.cache.clear();
    this.nodes.clear();
    this.cache.set(this.key(null),{items:[],cursor:null,loaded:true,loading:false});
    for(const {parentId,items} of branches){
      this.cache.set(this.key(parentId),{items,cursor:null,loaded:true,loading:false});
      for(const node of items)this.nodes.set(node.id,node);
    }
    return true;
  }

  private rowClick(node:TreeNode,event:MouseEvent):void{
    if(event.shiftKey){
      this.lastClick={id:'',at:0};
      if(this.selection.extend(this.flattened.flatMap(row=>row.node?[row.node.id]:[]),node.id)){
        this.render();
        return;
      }
    }
    if(event.ctrlKey||event.metaKey){
      this.lastClick={id:'',at:0};this.selection.toggle(node.id);this.render();return;
    }
    const now=Date.now();
    const sameRow=this.lastClick.id===node.id&&now-this.lastClick.at<DirectoryTree.doubleClickDelay;
    this.lastClick={id:node.id,at:now};
    const twice=sameRow&&event.detail>=2&&event.detail%2===0;
    if(!twice){this.focusRow(node);return;}
    if(this.lastToggle.id===node.id&&now-this.lastToggle.at<250)return;
    this.lastToggle={id:node.id,at:now};
    if(node.kind==='folder'||node.hasChildren)void this.toggle(node);
  }

  private focusRow(node:TreeNode):void{
    this.selection.select(node.id);
    this.render();
    this.actions.select(node);
  }

  private async load(parentId:string|null,more=false):Promise<void>{
    const key=this.key(parentId);
    const branch=this.cache.get(key)||{items:[],cursor:null,loaded:false,loading:false};
    if(branch.loading||(!more&&branch.loaded))return;
    branch.loading=true;this.cache.set(key,branch);
    const generation=this.generation;
    try{
      const merged=new Map((more?branch.items:[]).map(node=>[node.id,node]));
      let cursor=more?branch.cursor:null;
      do{
        const page:ChildrenPage=await window.reading.request('children',{parentId,cursor,limit:250,types:this.types});
        if(generation!==this.generation)return;
        for(const node of page.items)merged.set(node.id,node);
        cursor=page.cursor;
      }while(cursor);
      branch.items=[...merged.values()].sort((a,b)=>a.position-b.position||a.id.localeCompare(b.id));
      for(const node of branch.items)this.nodes.set(node.id,node);
      branch.cursor=null;branch.loaded=true;
    }finally{branch.loading=false;}
  }

  async toggle(node:TreeNode):Promise<void>{
    if(this.expanded.delete(node.id)){this.flatten();return;}
    this.expanded.add(node.id);
    this.flatten();
    try{await this.load(node.id);}finally{this.flatten();}
  }

  async refresh(parentIds:Array<string|null>,expandId?:string):Promise<void>{
    if(expandId)this.expanded.add(expandId);
    if(this.types.length){await this.reset();return;}
    const branches=new Set(parentIds);
    for(const id of parentIds){
      const node=id?this.nodes.get(id):undefined;
      if(node)branches.add(node.parentId);
    }
    for(const parentId of branches){
      const branch=this.cache.get(this.key(parentId));
      if(branch)branch.loaded=false;
      await this.load(parentId);
    }
    this.flatten();
  }

  async reveal(id:string):Promise<void>{
    const generation=this.generation;
    const path=await window.reading.request<TreeNode[]>('directoryPath',{id,types:this.types});
    if(generation!==this.generation)return;
    let parentId:string|null=null;
    for(const node of path){
      await this.load(parentId);
      if(generation!==this.generation)return;
      const branch=this.cache.get(this.key(parentId))!;
      const position=branch.items.findIndex(item=>item.id===node.id);
      if(position===-1)branch.items.push(node);
      else branch.items[position]=node;
      branch.items.sort((a,b)=>a.position-b.position||a.id.localeCompare(b.id));
      this.nodes.set(node.id,node);
      if(node.id!==id)this.expanded.add(node.id);
      parentId=node.id;
    }
    if(this.selection.anchor!==id)this.selection.select(id);
    this.flatten();
    const at=this.flattened.findIndex(row=>row.node?.id===id);
    if(at>=0){
      const rowTop=at*this.rowHeight;
      const centered=rowTop-this.host.clientHeight/2+this.rowHeight/2;
      const max=Math.max(0,this.host.scrollHeight-this.host.clientHeight);
      this.host.scrollTop=Math.max(0,Math.min(centered,max));
      this.render();
      requestAnimationFrame(()=>this.render());
    }
  }

  update(node:TreeNode):void{
    this.nodes.set(node.id,node);
    for(const branch of this.cache.values()){const at=branch.items.findIndex(item=>item.id===node.id);if(at>=0)branch.items[at]=node;}
    this.flatten();
  }

  private flatten():void{
    const result:Row[]=[];
    this.indexByNode.clear();this.branchEnds.clear();
    const branchRows=(id:string|null)=>sortTreeRows(this.cache.get(this.key(id))?.items??[],this.sort,id===null?'folder:unfiled':null);
    const stack=[{parentId:null as string|null,depth:0,ancestors:[] as boolean[],index:0,items:branchRows(null)}];
    while(stack.length){
      const frame=stack[stack.length-1],branch=this.cache.get(this.key(frame.parentId)),items=frame.items;
      if(frame.index>=items.length){

        if(frame.parentId)this.branchEnds.set(frame.parentId,result.length);stack.pop();continue;
      }
      const node=items[frame.index++],last=frame.index===items.length&&!branch?.cursor;
      this.indexByNode.set(node.id,result.length);result.push({node,parentId:frame.parentId,depth:frame.depth,last,ancestors:frame.ancestors});
      if(node.kind!=='folder'&&!node.hasChildren)this.expanded.delete(node.id);
      if(this.expanded.has(node.id))stack.push({parentId:node.id,depth:frame.depth+1,ancestors:[...frame.ancestors,last],index:0,items:branchRows(node.id)});
    }
    this.flattened=result;
    updateTreeToggle(this.expandButton,!!this.host.closest('details')?.open&&this.hasExpandedBranches());
    this.spacer.style.height=(result.length*this.rowHeight)+'px';
    this.render();
  }

  private render():void{
    const first=Math.max(0,Math.floor(this.host.scrollTop/this.rowHeight)-8);
    const count=Math.ceil(this.host.clientHeight/this.rowHeight)+16;
    const elements:HTMLElement[]=[],keep=new Set<string>();
    for(let index=first;index<Math.min(this.flattened.length,first+count);index++){
      const row=this.flattened[index];
      const key=row.node?'node:'+row.node.id:'more:'+row.parentId;
      const selected=!!row.node&&this.selection.includes(row.node.id);
      const signature=JSON.stringify([index,row.depth,row.last,row.ancestors,row.parentId,row.node?.title,row.node?.kind,
        row.node?.hasChildren,row.node?.sourceId,row.node?.parentId,this.expanded.has(row.node?.id||''),row.node?.kind==='folder'?this.counts[row.node.id]:null]);
      keep.add(key);
      const previous=this.rendered.get(key);
      if(previous?.signature===signature){
        previous.element.classList.toggle('is-active',selected);
        elements.push(previous.element);continue;
      }
      const element=document.createElement('div');
      this.rendered.set(key,{element,signature});
      element.className='tree-row'+(selected?' is-active':'');
      element.style.top=index*this.rowHeight+'px';
      element.style.paddingLeft=(row.depth*20+3)+'px';
      if(row.depth){
        row.ancestors.forEach((last,depth)=>{
          if(last||depth===0)return;
          const guide=document.createElement('span');guide.className='tree-rail';
          guide.style.left=(depth*20-7)+'px';element.append(guide);
        });
        const elbow=document.createElement('span');
        elbow.className='tree-elbow'+(row.last?' is-last':'');
        elbow.style.left=(row.depth*20-7)+'px';element.append(elbow);
      }
      if(row.more){
        const more=document.createElement('button');more.className='tree-more';more.textContent=t('加载更多…');
        more.onclick=()=>this.load(row.parentId,true).then(()=>this.flatten());
        element.append(more);elements.push(element);continue;
      }
      const node=row.node!;
      element.dataset.id=node.id;
      element.dataset.kind=node.kind;
      const toggle=document.createElement('button');toggle.className='tree-toggle';
      const expandable=node.kind==='folder'||node.hasChildren;
      toggle.disabled=!expandable;
      if(expandable){
        const open=this.expanded.has(node.id);
        toggle.textContent=open?'−':'+';
        toggle.setAttribute('aria-expanded',String(open));
        toggle.setAttribute('aria-label',open?t('折叠'):t('展开'));
      }
      toggle.onclick=event=>{event.stopPropagation();void this.toggle(node);};
      const label=document.createElement('button');label.className='tree-label';
      label.title=node.title;
      const badge=document.createElement('span');
      badge.className='tree-type tree-type-'+node.kind;
      if(node.kind==='folder')setIcon(badge,'folder');else badge.textContent=node.kind==='cloze'?'L':'T';
      badge.setAttribute('aria-hidden','true');
      const text=document.createElement('span');text.className='tree-name';text.textContent=node.title;
      label.append(badge,text);
      label.onkeydown=event=>{
        if(event.key==='ArrowRight'&&expandable&&!this.expanded.has(node.id))void this.toggle(node);
        if(event.key==='ArrowLeft'&&this.expanded.has(node.id))void this.toggle(node);
      };
      this.bindDragSource(element,node);
      element.oncontextmenu=event=>{event.preventDefault();event.stopPropagation();this.actions.context(node,event);};
      element.append(toggle,label);
      if(node.kind==='folder'){
        const counts=this.counts[node.id]||{new:0,learning:0,review:0};
        const group=document.createElement('span');group.className='folder-counts';group.setAttribute('aria-label',t('新卡 {0}，学习中 {1}，到期复习 {2}',counts.new,counts.learning,counts.review));
        for(const [name,value] of [['new',counts.new],['learning',counts.learning],['review',counts.review]] as const){
          const badge=document.createElement('span');badge.className='count-'+name+(value===0?' is-zero':'');badge.textContent=String(value);group.append(badge);
        }
        element.append(group);
      }
      elements.push(element);
    }
    for(const [key,record] of this.rendered)if(!keep.has(key)){
      record.element.remove();this.rendered.delete(key);
    }
    const desired=new Set(elements);
    for(const element of Array.from(this.layer.children))if(!desired.has(element as HTMLElement))element.remove();
    let reference=this.layer.firstChild;
    for(const element of elements){
      if(element===reference)reference=reference.nextSibling;
      else this.layer.insertBefore(element,reference);
    }
    this.renderSticky();
  }
  private bindDragSource(row:HTMLElement,node:TreeNode):void{
    row.addEventListener('pointerdown',event=>{
      if(event.button!==0||event.isPrimary===false)return;
      if((event.target as HTMLElement).closest('.tree-toggle'))return;
      this.pointer={x:event.clientX,y:event.clientY,node,dragging:false,pointerId:event.pointerId};
    });
  }

  private dragMove(event:PointerEvent):void{
    const pointer=this.pointer;
    if(!pointer)return;
    if(!pointer.dragging){
      if(Math.hypot(event.clientX-pointer.x,event.clientY-pointer.y)<4)return;
      pointer.dragging=true;
      this.dragged=this.selectedForMove(pointer.node);
      document.body.classList.add('is-dragging-tree');
    }
    event.preventDefault();
    this.paintDropTarget(event.clientX,event.clientY);
  }

  private dragEnd(event:PointerEvent):void{
    const pointer=this.pointer;
    this.pointer=null;
    this.clearDropPaint();
    document.body.classList.remove('is-dragging-tree');
    if(!pointer?.dragging)return;
    const drop=this.dropAt(event.clientX,event.clientY);
    const nodes=this.dragged;
    this.dragged=[];
    if(!drop||!nodes.length)return;
    this.actions.move(nodes,drop.parentId,drop.peerId,drop.allowCardParent,drop.after);
  }

  private dragCancel():void{
    this.pointer=null;
    this.dragged=[];
    this.clearDropPaint();
    document.body.classList.remove('is-dragging-tree');
  }

  private dropTargetAt(x:number,y:number):{parentId:string|null;peerId?:string;after:boolean;allowCardParent:boolean;row?:HTMLElement}|null{
    const element=document.elementFromPoint(x,y) as HTMLElement|null;
    const row=element?.closest('.tree-row') as HTMLElement|null;
    if(!row||!row.dataset.id)return null;
    const target=this.nodes.get(row.dataset.id);
    if(!target)return null;
    if(!this.dragged.length||this.dragged.some(node=>node.id===target.id))return null;
    const folder=target.kind==='folder';
    const bounds=row.getBoundingClientRect();
    const offset=(y-bounds.top)/bounds.height;
    const sameGroup=this.dragged.every(node=>(node.kind==='folder')===folder);
    if(this.sort==='position'&&sameGroup&&(offset<.25||offset>.75))
      return {parentId:target.parentId,peerId:target.id,after:offset>.75,allowCardParent:false};
    if(folder||this.dragged.every(node=>node.kind!=='folder'))
      return {parentId:target.id,after:false,allowCardParent:!folder,row};
    return null;
  }

  private paintDropTarget(x:number,y:number):void{
    this.clearDropPaint();
    const drop=this.dropTargetAt(x,y);
    if(!drop){
      if(this.dragged.length&&this.dragged.every(node=>node.kind==='folder')&&this.overHost(x,y))
        this.host.classList.add('drop-root');
      return;
    }
    const row=drop.row??this.rowElement(drop.peerId);
    if(!row)return;
    row.classList.add(drop.peerId?(drop.after?'is-list-drop-target':'is-before-drop-target'):'is-drop-target');
  }

  private dropAt(x:number,y:number):{parentId:string|null;peerId?:string;after:boolean;allowCardParent:boolean}|null{
    const drop=this.dropTargetAt(x,y);
    if(drop)return drop;
    if(this.dragged.length&&this.dragged.every(node=>node.kind==='folder')&&this.overHost(x,y))
      return {parentId:null,after:false,allowCardParent:false};
    return null;
  }

  private rowElement(id:string|undefined):HTMLElement|null{
    if(!id)return null;
    return this.layer.querySelector<HTMLElement>(`.tree-row[data-id="${id}"]`);
  }

  private overHost(x:number,y:number):boolean{
    const bounds=this.host.getBoundingClientRect();
    return x>=bounds.left&&x<=bounds.right&&y>=bounds.top&&y<=bounds.bottom;
  }

  private clearDropPaint():void{
    this.host.classList.remove('drop-root');
    for(const row of Array.from(this.layer.querySelectorAll('.is-drop-target,.is-before-drop-target,.is-list-drop-target')))
      row.classList.remove('is-drop-target','is-before-drop-target','is-list-drop-target');
  }

  private rootIndex(index:number):number{
    let parent=this.flattened[index].parentId;
    while(parent){
      const parentIndex=this.indexByNode.get(parent);
      if(parentIndex===undefined)break;
      index=parentIndex;
      parent=this.flattened[index].parentId;
    }
    return index;
  }

  private renderSticky():void{
    if(!this.host.clientHeight||!this.flattened.length){
      this.topSticky.replaceChildren();this.bottomSticky.replaceChildren();
      return;
    }
    const last=Math.min(this.flattened.length-1,
      Math.ceil((this.host.scrollTop+this.host.clientHeight)/this.rowHeight)-1);
    const branchIndex=this.rootIndex(last);
    const branch=this.flattened[branchIndex].node;
    const below:number[]=[];
    for(let index=(branch&&this.branchEnds.get(branch.id))??(last+1);index<this.flattened.length;){
      const node=this.flattened[index].node;
      if(node?.kind==='folder'){
        below.push(index);
        break;
      }
      index=(node&&this.branchEnds.get(node.id))??(index+1);
    }
    this.renderStickyRows(this.topSticky,this.topAncestorIndices(below.length),'top');
    this.renderStickyRows(this.bottomSticky,below,'bottom');
  }

  private topAncestorIndices(bottomRows:number):number[]{
    const {scrollTop,clientHeight}=this.host;
    const limit=Math.floor(clientHeight/this.rowHeight)-bottomRows-1;
    const ancestors:number[]=[];
    let parentId:string|null=null;
    for(let depth=0;depth<limit;depth++){
      const slot=scrollTop+depth*this.rowHeight;
      let index=Math.floor(slot/this.rowHeight);
      let row=this.flattened[index];
      while(row&&row.depth>depth){
        const parentIndex=row.parentId?this.indexByNode.get(row.parentId):undefined;
        if(parentIndex===undefined)break;
        index=parentIndex;row=this.flattened[index];
      }
      if(!row?.node||row.depth!==depth||row.parentId!==parentId||index*this.rowHeight>=slot)break;
      const end=this.branchEnds.get(row.node.id);
      if(end===undefined||end*this.rowHeight<=slot+this.rowHeight)break;
      ancestors.push(index);parentId=row.node.id;
    }
    return ancestors;
  }

  private renderStickyRows(container:HTMLElement,indices:number[],side:'top'|'bottom'):void{
    const previous=new Map(Array.from(container.children,child=>{
      const row=child as HTMLElement;
      return [row.dataset.id!,row] as const;
    }));
    let next=container.firstElementChild;
    for(const index of indices){
      const row=this.flattened[index],node=row.node!;
      const signature=JSON.stringify([row.depth,node.title,node.kind,node.parentId,this.expanded.has(node.id),this.counts[node.id]]);
      const existing=previous.get(node.id);
      const element=existing?.dataset.stickySignature===signature?existing:this.stickyRow(index,side);
      element.dataset.stickySignature=signature;
      element.classList.toggle('is-active',this.selection.includes(node.id));
      element.style.paddingLeft=Math.min(row.depth*20+3,Math.max(3,this.host.clientWidth-105))+'px';
      if(element===next)next=element.nextElementSibling;
      else container.insertBefore(element,next);
      if(existing===element)previous.delete(node.id);
    }
    for(const element of previous.values())element.remove();
  }
  private stickyRow(index:number,side:'top'|'bottom'){
    const row=this.flattened[index],node=row.node!,element=document.createElement('div');
    element.className='tree-row sticky-row'+(this.selection.includes(node.id)?' is-active':'');
    element.dataset.id=node.id;element.dataset.kind=node.kind;element.dataset.side=side;
    const open=this.expanded.has(node.id);
    const toggle=document.createElement('button');toggle.className='tree-toggle';toggle.textContent=open?'−':'+';
    toggle.setAttribute('aria-label',t('收展 {0}',node.title));toggle.setAttribute('aria-expanded',String(open));
    toggle.onclick=event=>{event.stopPropagation();void this.toggle(node);};
    const label=document.createElement('button');label.className='tree-label';label.title=node.title;
    const badge=document.createElement('span');badge.className='tree-type tree-type-'+node.kind;if(node.kind==='folder')setIcon(badge,'folder');else badge.textContent=node.kind==='cloze'?'L':'T';
    const text=document.createElement('span');text.className='tree-name';text.textContent=node.title;label.append(badge,text);
    this.bindDragSource(element,node);
    element.append(toggle,label);
    if(node.kind==='folder'){const group=document.createElement('span');group.className='folder-counts';const counts=this.counts[node.id]||{new:0,learning:0,review:0};for(const key of ['new','learning','review'] as const){const count=document.createElement('span');count.className='count-'+key+(counts[key]===0?' is-zero':'');count.textContent=String(counts[key]);group.append(count);}element.append(group);}
    element.oncontextmenu=event=>{event.preventDefault();this.actions.context(node,event);};return element;
  }
}
