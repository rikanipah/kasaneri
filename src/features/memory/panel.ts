import { t } from '../../core/i18n';
import { bindTreeFilters,bindTreeSort,sortTreeRows,TreeSelection,updateTreeFilters,updateTreeToggle,type TreeSort,type TreeType } from '../../ui/tree-controls';
import type {CardRelationKey,MemoryTreeCard,MemoryTreeLink,MemoryTreeRowItem,MemoryTreeSnapshot} from '../../core/model';

interface Actions {
  add(id:string,targetId:string,kind:'related'|'memory'):void;
  open(id:string):void;
  dragged():string[];
  link(ids:string[],target:string,kind:'related'|'memory'):void;
  relate(ids:string[],targetId:string,zone:'parent'|'sibling'|'child',parentId?:string):void;
  context(targetId:string,kind:MemoryTreeLink['kind'],relation:CardRelationKey|null,event:MouseEvent,prerequisite?:boolean,role?:string):void;
  error(message:string):void;
}

export class CardRelationsPanel {
  private cardId:string|null=null;
  private readonly tree:HTMLUListElement;
  private readonly listViewport:HTMLElement;
  private roots:string[]=[];
  private readonly selection=new TreeSelection();
  private readonly expandButton:HTMLButtonElement;
  private readonly filters:HTMLElement;
  private types:TreeType[]=[];
  private sort:TreeSort='position';
  private displayed=new Map<string,MemoryTreeCard>();
  private cards=new Map<string,MemoryTreeCard>();
  private pointer:{id:string;key:string;x:number;y:number;dragging:boolean}|null=null;
  private draggingKeys:string[]=[];
  private suppressClick=false;
  private rows:MemoryTreeRowItem[]=[];
  private displayedRows:MemoryTreeRowItem[]=[];
  private collapsedRows=new Set<string>();
  private prerequisites=new Set<string>();
  private signature='';
  private readonly collapsed=new Set<string>();
  private showVersion=0;

  constructor(private readonly host:HTMLDetailsElement,private readonly actions:Actions){
    this.tree=host.querySelector('#memory-tree')!;
    this.listViewport=host.querySelector('.relation-panel')!;
    host.querySelector<HTMLElement>('.tree-heading-space')!.onclick=event=>{
      event.preventDefault();
      this.clearSelection();
    };
    this.listViewport.addEventListener('click',event=>{
      if(!(event.target as Element).closest('.tree-row'))this.clearSelection();
    });
    this.expandButton=host.querySelector('#memory-toggle-all')!;
    this.filters=host.querySelector('#memory-filters')!;
    this.expandButton.onclick=event=>{event.preventDefault();};
    host.addEventListener('toggle',()=>this.updateExpandButton());
    const allTypes:TreeType[]=['topic','material','cloze'];
    try{
      const saved:unknown=JSON.parse(localStorage.getItem('ir.memoryTree.types')??'null');
      this.types=Array.isArray(saved)?saved.filter(type=>['topic','material','cloze'].includes(type)):allTypes;
      if(!localStorage.getItem('ir.memoryTree.emptyIsAll')){
        if(Array.isArray(saved)&&this.types.length===0)this.types=[...allTypes];
        localStorage.setItem('ir.memoryTree.emptyIsAll','1');
      }
    }catch{this.types=allTypes;}
    updateTreeFilters(this.filters,this.types);
    bindTreeFilters(this.filters,type=>{
      if(type==='all')this.types=this.types.length===3?[]:[...allTypes];
      else this.types=this.types.includes(type)?this.types.filter(value=>value!==type):[...this.types,type];
      updateTreeFilters(this.filters,this.types);
      try{localStorage.setItem('ir.memoryTree.types',JSON.stringify(this.types));}catch{}
      this.renderTree();
    });
    bindTreeSort(host.querySelector('#memory-sort')!,'ir.memoryTree.sort',sort=>{this.sort=sort;this.renderTree();});
    const dropDestination=(event:DragEvent)=>{
      const element=event.target as HTMLElement;
      const row=element.closest<HTMLElement>('.tree-row[data-card-id]');
      if(row){
        const target=row.dataset.cardId;
        if(!this.cardId||target!==this.cardId)return null;
        const ids=this.actions.dragged().filter(id=>id!==target);
        return ids.length?{target,ids,kind:'memory' as const,element:row}:null;
      }
      if(!this.cardId||!element.closest('.relation-panel'))return null;
      const ids=this.actions.dragged().filter(id=>id!==this.cardId);
      return ids.length?{target:this.cardId,ids,kind:'related' as const,element:this.listViewport}:null;
    };
    let indicator:HTMLElement|null=null;
    const clear=()=>{indicator?.classList.remove('is-drop-target');indicator=null;};
    this.listViewport.ondragover=event=>{
      const drop=dropDestination(event);clear();
      if(!drop)return;
      event.preventDefault();
      indicator=drop.element;indicator.classList.add('is-drop-target');
    };
    this.listViewport.ondragleave=clear;
    this.listViewport.ondrop=event=>{
      const drop=dropDestination(event);clear();
      if(!drop)return;
      event.preventDefault();this.actions.link(drop.ids,drop.target,drop.kind);
    };
    window.addEventListener('pointermove',event=>this.dragMove(event));
    window.addEventListener('pointerup',event=>this.dragEnd(event));
    window.addEventListener('pointercancel',()=>this.dragCancel());
    try{const saved=JSON.parse(localStorage.getItem('ir.memoryTree.collapsed')||'[]');if(Array.isArray(saved))for(const value of saved)if(typeof value==='string')this.collapsed.add(value);}catch{}
    this.tree.addEventListener('contextmenu',event=>{
      if((event.target as HTMLElement).closest('.tree-row'))return;
      event.preventDefault();
    });
  }

  clearSelection():void{
    this.selection.select(null);
    this.markSelection();
  }

  focusCard(id:string,revealPanel=true):void{
    if(revealPanel)this.host.open=true;
    else if(!this.host.open)return;
    const row=this.tree.querySelector<HTMLElement>(`.tree-row[data-card-id="${CSS.escape(id)}"][data-role="current"]`) ??
      this.tree.querySelector<HTMLElement>(`.tree-row[data-card-id="${CSS.escape(id)}"]`);
    if(!row)return;
    row.click();
    row.scrollIntoView({block:'nearest'});
    this.listViewport.scrollLeft=0;
  }

  async show(id:string|null):Promise<void>{
    const version=++this.showVersion;
    if(!id){this.cardId=null;this.host.hidden=true;return;}
    const {roots,cards,rows,prerequisites}=await window.reading.request<MemoryTreeSnapshot>('memoryTree',{id});
    if(version!==this.showVersion)return;
    const changed=id!==this.cardId;
    const scrollTop=this.listViewport.scrollTop;
    const wasSelected=this.selection.includes('current:'+id)&&this.selection.anchor==='current:'+id;
    if(changed&&!wasSelected)this.selection.select('current:'+id);
    const sameTree=roots.length===this.roots.length&&roots.every((root,index)=>root===this.roots[index]);
    const signature=JSON.stringify([rows,prerequisites]);
    this.cardId=id;
    this.host.hidden=false;
    if(signature===this.signature){
      this.markSelection();
      this.listViewport.scrollLeft=0;
      if(changed&&!wasSelected)this.scrollToCurrent();
      return;
    }
    this.signature=signature;
    this.roots=roots;
    this.cards=new Map(cards.map(card=>[card.id,card]));
    this.rows=rows;
    this.prerequisites=new Set(prerequisites);
    this.renderTree();
    this.listViewport.scrollTop=sameTree?scrollTop:0;
    this.listViewport.scrollLeft=0;
    if(changed||!sameTree)this.scrollToCurrent();
  }

  private renderTree(){
    const all=this.filteredRows();
    const hasChildren=new Map<string,boolean>();
    for(let i=0;i<all.length;i++)hasChildren.set(all[i].key,this.hasNextAt(all,i));
    this.displayedRows=this.visibleRows(all,hasChildren);
    const next=document.createDocumentFragment();
    const lastAt:boolean[]=[];
    for(const [index,row] of this.displayedRows.entries()){
      const last=this.isLastAt(index);
      lastAt[row.depth]=last;
      next.append(this.buildRow(row,last,lastAt,hasChildren.get(row.key)===true));
    }
    this.tree.replaceChildren(next);
    this.markSelection();
    this.updateExpandButton();
  }

  private hasNextAt(rows:MemoryTreeRowItem[],index:number):boolean{
    for(let i=index+1;i<rows.length;i++)if(rows[i].depth>rows[index].depth)return true;
    return false;
  }

  private visibleRows(all:MemoryTreeRowItem[],hasChildren:Map<string,boolean>):MemoryTreeRowItem[]{
    const visible:MemoryTreeRowItem[]=[];
    let hideDepth=-1;
    for(let i=0;i<all.length;i++){
      const row=all[i];
      if(hideDepth>=0&&row.depth>hideDepth)continue;
      hideDepth=-1;
      visible.push(row);
      if(this.collapsedRows.has(row.key)&&hasChildren.get(row.key))hideDepth=row.depth;
    }
    return visible;
  }

  private filteredRows():MemoryTreeRowItem[]{
    return this.rows.filter(row=>this.types.includes(row.kind));
  }

  dropFromDirectory(ids:string[],x:number,y:number):boolean{
    if(!this.cardId)return false;
    const element=document.elementFromPoint(x,y) as HTMLElement|null;
    if(!element?.closest('.relation-panel'))return false;
    const cards=ids.filter(id=>id!==this.cardId);
    if(!cards.length)return false;
    const row=element.closest<HTMLElement>('.tree-row[data-card-id]');
    if(row){
      const drop=this.dropAt(x,y);
      if(!drop||cards.includes(drop.target))return false;
      this.actions.relate(cards,drop.target,drop.zone,drop.parentId);
    }else{
      this.actions.link(cards,this.cardId,'memory');
    }
    return true;
  }

  private updateExpandButton():void{
    updateTreeToggle(this.expandButton,false);
  }

  private dragMove(event:PointerEvent):void{
    const pointer=this.pointer;
    if(!pointer)return;
    if(!pointer.dragging){
      if(Math.hypot(event.clientX-pointer.x,event.clientY-pointer.y)<4)return;
      pointer.dragging=true;
      const picked=this.selection.includes(pointer.key)
        ?[...this.tree.querySelectorAll<HTMLElement>('[data-selection-key]')]
          .filter(row=>this.selection.includes(row.dataset.selectionKey!))
          .map(row=>row.dataset.cardId!)
        :[pointer.id];
      this.draggingKeys=[...new Set(picked.filter(Boolean))];
    }
    event.preventDefault();
    this.paintDrop(event.clientX,event.clientY);
  }

  private dropAt(x:number,y:number):{row:HTMLElement;target:string;zone:'parent'|'sibling'|'child';parentId?:string}|null{
    const row=(document.elementFromPoint(x,y) as HTMLElement|null)?.closest<HTMLElement>('.tree-row[data-card-id]');
    const target=row?.dataset.cardId;
    if(!row||!target||this.draggingKeys.includes(target))return null;
    const bounds=row.getBoundingClientRect();
    const offset=bounds.height?(y-bounds.top)/bounds.height:.5;
    const zone: 'parent'|'sibling'|'child'=offset<.25?'parent':offset>.75?'child':'sibling';
    const parentId=zone==='sibling'?this.parentRowId(row):undefined;
    return {row,target,zone,parentId};
  }

  private parentRowId(row:HTMLElement):string|undefined{
    const rows=[...this.tree.querySelectorAll<HTMLElement>('.tree-row[data-card-id]')];
    const at=rows.indexOf(row);
    if(at<=0)return undefined;
    const depth=Number(row.dataset.depth??0);
    for(let i=at-1;i>=0;i--)if(Number(rows[i].dataset.depth??0)<depth)return rows[i].dataset.cardId;
    return undefined;
  }

  private paintDrop(x:number,y:number):void{
    this.clearDrop();
    const drop=this.dropAt(x,y);
    if(!drop)return;
    drop.row.classList.add(drop.zone==='parent'?'is-before-drop-target':drop.zone==='child'?'is-list-drop-target':'is-drop-target');
  }

  private clearDrop():void{
    for(const row of this.tree.querySelectorAll('.is-drop-target,.is-before-drop-target,.is-list-drop-target'))
      row.classList.remove('is-drop-target','is-before-drop-target','is-list-drop-target');
  }

  private dragEnd(event:PointerEvent):void{
    const pointer=this.pointer;
    this.pointer=null;
    this.clearDrop();
    if(!pointer?.dragging){this.draggingKeys=[];return;}
    this.suppressClick=true;
    const ids=this.draggingKeys;
    this.draggingKeys=[];
    const drop=this.dropAt(event.clientX,event.clientY);
    if(!drop||ids.includes(drop.target))return;
    this.actions.relate(ids,drop.target,drop.zone,drop.parentId);
  }

  private dragCancel():void{
    this.pointer=null;this.draggingKeys=[];this.clearDrop();
  }

  private markSelection(){
    for(const row of this.tree.querySelectorAll<HTMLElement>('[data-selection-key]')){
      row.classList.toggle('is-active',this.selection.includes(row.dataset.selectionKey!));
      const label=row.querySelector('.tree-label')!;
      if(row.dataset.cardId===this.cardId&&row.dataset.role==='current')label.setAttribute('aria-current','true');
      else label.removeAttribute('aria-current');
    }
  }

  private isLastAt(index:number):boolean{
    const rows=this.displayedRows,row=rows[index];
    for(let i=index+1;i<rows.length;i++){
      if(rows[i].depth<row.depth)return true;
      if(rows[i].depth===row.depth)return false;
    }
    return true;
  }

  private buildRow(item:MemoryTreeRowItem,last:boolean,lastAt:boolean[],hasChildren=false):HTMLElement{
    const li=document.createElement('li');
    li.dataset.rowKey=item.key;
    const row=document.createElement('div');
    row.className='tree-row';
    row.dataset.kind=item.kind;
    row.dataset.cardId=item.id;
    row.dataset.role=item.role;
    row.dataset.selectionKey=item.key;
    row.dataset.depth=String(item.depth);
    row.style.paddingLeft=(item.depth*20+3)+'px';
    if(item.depth){
      for(let depth=0;depth<item.depth;depth++){
        if(lastAt[depth]||depth===0&&item.depth>1)continue;
        const rail=document.createElement('span');rail.className='tree-rail';
        rail.style.left=(depth*20-7)+'px';row.append(rail);
      }
      const elbow=document.createElement('span');
      elbow.className='tree-elbow'+(last?' is-last':'');
      elbow.style.left=(item.depth*20-7)+'px';row.append(elbow);
    }
    const badge=document.createElement('span');
    badge.className='tree-type tree-type-'+item.kind;
    badge.textContent=item.kind==='cloze'?'L':'T';
    badge.setAttribute('aria-hidden','true');
    const label=document.createElement('button');
    label.type='button';label.className='tree-label';label.title=item.title;
    label.append(badge);
    if(this.prerequisites.has(item.id)){
      const dot=document.createElement('span');dot.className='prerequisite-badge';dot.textContent='●';
      dot.title=t('先修卡片');dot.setAttribute('aria-hidden','true');label.append(dot);
    }
    if(item.arrow){
      const arrow=document.createElement('span');arrow.className='relation-link-badge';arrow.textContent='↗';
      arrow.title=t('关联卡片（只用于跳转）');arrow.setAttribute('aria-hidden','true');label.append(arrow);
    }
    const text=document.createElement('span');text.className='tree-name';text.textContent=item.title;
    label.append(text);
    const toggle=document.createElement('button');
    toggle.type='button';toggle.className='tree-toggle';toggle.disabled=!hasChildren;
    const open=!this.collapsedRows.has(item.key);
    if(hasChildren){
      toggle.textContent=open?'−':'+';
      toggle.setAttribute('aria-expanded',String(open));
      toggle.setAttribute('aria-label',open?t('折叠'):t('展开'));
    }
    toggle.onclick=event=>{
      event.stopPropagation();
      if(!hasChildren)return;
      if(!this.collapsedRows.delete(item.key))this.collapsedRows.add(item.key);
      this.renderTree();
    };
    row.append(toggle,label);
    this.bindCard(row,item.id,item.kind,item.relation);
    li.append(row);
    return li;
  }

  private bindCard(row:HTMLElement,id:string,kind:MemoryTreeLink['kind'],relation:CardRelationKey|null){
    row.onpointerdown=event=>{
      this.suppressClick=false;
      if(event.button!==0||event.isPrimary===false)return;
      this.pointer={id,key:row.dataset.selectionKey!,x:event.clientX,y:event.clientY,dragging:false};
    };
    row.onclick=event=>{
      if(this.suppressClick){this.suppressClick=false;return;}
      const key=row.dataset.selectionKey!;
      if((event.target as HTMLElement).closest('.tree-toggle'))return;
      if(event.shiftKey){
        const visible=[...this.tree.querySelectorAll<HTMLElement>('[data-selection-key]')]
          .filter(item=>!item.closest('ul[hidden]')).map(item=>item.dataset.selectionKey!);
        if(this.selection.extend(visible,key)){this.markSelection();return;}
      }
      if(event.ctrlKey||event.metaKey){this.selection.toggle(key);this.markSelection();return;}
      this.selection.select(key);
      this.markSelection();
    };
    row.ondblclick=event=>{
      if(!event.shiftKey&&!event.ctrlKey&&!event.metaKey&&!(event.target as HTMLElement).closest('.tree-toggle'))this.actions.open(id);
    };
    row.oncontextmenu=event=>{event.preventDefault();this.actions.context(id,kind,relation,event,this.prerequisites.has(id),row.dataset.role);};
  }

  private scrollToCurrent(){
    if(!this.host.open)return;
    const selected=this.tree.querySelector<HTMLElement>('.tree-row[aria-current="true"]')??
      this.tree.querySelector<HTMLElement>('.tree-label[aria-current="true"]');
    if(!selected)return;
    const bounds=this.listViewport.getBoundingClientRect(),row=selected.getBoundingClientRect();
    if(row.top<bounds.top)this.listViewport.scrollTop+=row.top-bounds.top;
    else if(row.bottom>bounds.bottom)this.listViewport.scrollTop+=row.bottom-bounds.bottom;
  }

  openPicker(id:string,kind:'related'|'memory'='related',onPick?:(targetId:string)=>void,
    scope:'all'|'parent'|'child'|'sibling'='all'){
    void window.reading.pickCard({sourceId:id,kind,scope:kind==='memory'?'all':scope}).then(target=>{
      if(!target)return;
      if(onPick)onPick(target);else this.actions.add(id,target,kind);
    }).catch(error=>this.actions.error(String(error)));
  }
}
