import { t } from '../core/i18n';
import { bindTreeFilters,bindTreeSort,sortTreeRows,TreeSelection,updateTreeFilters,updateTreeToggle,type TreeSort,type TreeType } from './tree-controls';
import type {CardRelationCandidate,CardRelationKey,MemoryTreeCard,MemoryTreeLink,MemoryTreeSnapshot} from '../core/model';

interface Actions {
  add(id:string,targetId:string,kind:'related'|'memory'):void;
  open(id:string):void;
  dragged():string[];
  link(ids:string[],target:string,kind:'related'|'memory'):void;
  context(targetId:string,kind:MemoryTreeLink['kind'],relation:CardRelationKey|null,event:MouseEvent):void;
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
  private signature='';
  private readonly collapsed=new Set<string>();
  private readonly input:HTMLInputElement;
  private readonly results:HTMLElement;
  private readonly confirm:HTMLButtonElement;
  private candidates:CardRelationCandidate[]=[];
  private searchTimer:ReturnType<typeof setTimeout>|undefined;
  private searchVersion=0;
  private activeResult=-1;
  private showVersion=0;

  constructor(private readonly host:HTMLDetailsElement,private readonly picker:HTMLDialogElement,
    private readonly actions:Actions){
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
    this.expandButton.onclick=event=>{
      event.preventDefault();
      const expand=!this.host.open||!this.hasExpandedBranches();
      if(expand)this.host.open=true;
      this.setAllExpanded(expand);
    };
    host.addEventListener('toggle',()=>this.updateExpandButton());
    try{
      const saved:unknown=JSON.parse(localStorage.getItem('ir.memoryTree.types')??'[]');
      if(Array.isArray(saved))this.types=saved.filter(type=>['topic','material','cloze'].includes(type));
    }catch{}
    updateTreeFilters(this.filters,this.types);
    bindTreeFilters(this.filters,type=>{
      this.types=this.types.includes(type)?this.types.filter(value=>value!==type):[...this.types,type];
      updateTreeFilters(this.filters,this.types);
      try{localStorage.setItem('ir.memoryTree.types',JSON.stringify(this.types));}catch{}
      this.renderTree();
    });
    bindTreeSort(host.querySelector('#memory-sort')!,'ir.memoryTree.sort',sort=>{this.sort=sort;this.renderTree();});
    const dropDestination=(event:DragEvent)=>{
      const element=event.target as HTMLElement;
      const row=element.closest<HTMLElement>('.tree-row[data-card-id]');
      const branch=element.closest<HTMLElement>('li[data-memory-id]');
      const target=row?.dataset.cardId??branch?.dataset.memoryId??this.cardId;
      const ids=this.actions.dragged().filter(id=>id!==target);
      return target&&ids.length?{target,ids,kind:row||branch?'memory' as const:'related' as const,element:row??branch??this.listViewport}:null;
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
    this.input=picker.querySelector('input')!;
    this.results=picker.querySelector('.relation-results')!;
    this.confirm=picker.querySelector('.relation-confirm')!;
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

  focusCard(id:string):void{
    if(!this.cards.has(id))return;
    this.host.open=true;
    const chain:string[]=[];
    const walk=(from:string,path:string[]):boolean=>{
      if(from===id){chain.push(...path);return true;}
      const card=this.cards.get(from);
      if(!card)return false;
      const next=[...card.children,...card.related.map(target=>target.id)];
      return next.some(child=>walk(child,[...path,from]));
    };
    for(const root of this.roots)if(walk(root,[]))break;
    let changed=false;
    for(const ancestor of chain)if(this.collapsed.delete(ancestor))changed=true;
    if(changed){this.saveCollapsed();this.renderTree();}
    const row=this.tree.querySelector<HTMLElement>(`[data-card-id="${CSS.escape(id)}"]`);
    if(!row)return;
    row.click();
    row.scrollIntoView({block:'nearest'});
  }

  async show(id:string|null):Promise<void>{
    const version=++this.showVersion;
    if(!id){this.cardId=null;this.host.hidden=true;return;}
    const {roots,cards}=await window.reading.request<MemoryTreeSnapshot>('memoryTree',{id});
    if(version!==this.showVersion)return;
    const changed=id!==this.cardId;
    const scrollTop=this.listViewport.scrollTop;
    const wasSelected=this.selection.includes(id)&&this.selection.anchor===id;
    if(changed&&!wasSelected)this.selection.select(id);
    const sameTree=roots.length===this.roots.length&&roots.every((root,index)=>root===this.roots[index]);
    const signature=JSON.stringify([roots,cards.map(({onPath,...card})=>card)]);
    this.cardId=id;
    this.host.hidden=false;
    if(signature===this.signature){
      this.markSelection();
      if(changed&&!wasSelected)this.scrollToCurrent();
      return;
    }
    this.signature=signature;
    this.roots=roots;
    this.cards=new Map(cards.map(card=>[card.id,card]));
    this.renderTree();
    this.listViewport.scrollTop=sameTree?scrollTop:0;
    if(changed||!sameTree)this.scrollToCurrent();
  }

  private renderTree(){
    this.displayed=this.filteredCards();
    const next=document.createDocumentFragment();
    const roots=this.roots.flatMap(id=>this.displayed.get(id)??[]);
    for(const card of sortTreeRows(roots,this.sort))this.appendCard(next,card.id);
    const focus=this.cardId?this.displayed.get(this.cardId):undefined;
    if(focus)for(const target of [...focus.related].sort((left,right)=>left.title.localeCompare(right.title,'zh')))this.appendRelated(next,focus,target);
    this.tree.replaceChildren(next);
    this.markSelection();
    this.updateExpandButton();
  }

  private filteredCards():Map<string,MemoryTreeCard>{
    if(!this.types.length)return this.cards;
    const filtered=new Map<string,MemoryTreeCard>();
    const visit=(id:string):boolean=>{
      const card=this.cards.get(id);
      if(!card)return false;
      const children=card.children.filter(visit);
      const related=card.related.filter(target=>this.types.includes(target.kind));
      if(!this.types.includes(card.kind)&&!children.length&&!related.length)return false;
      filtered.set(id,{...card,children,related});
      return true;
    };
    this.roots.forEach(visit);
    return filtered;
  }

  private hasExpandedBranches():boolean{
    return this.roots.some(id=>{
      const card=this.displayed.get(id);
      return !!card&&!!card.children.length&&!this.collapsed.has(id);
    });
  }

  private updateExpandButton():void{
    updateTreeToggle(this.expandButton,this.host.open&&this.hasExpandedBranches());
  }

  private setAllExpanded(expanded:boolean){
    const scrollTop=this.listViewport.scrollTop;
    for(const card of this.cards.values()){
      if(!card.children.length)continue;
      if(expanded)this.collapsed.delete(card.id);
      else this.collapsed.add(card.id);
    }
    this.saveCollapsed();
    this.renderTree();
    this.listViewport.scrollTop=scrollTop;
    if(expanded)this.scrollToCurrent();
  }

  private saveCollapsed(){
    try{localStorage.setItem('ir.memoryTree.collapsed',JSON.stringify([...this.collapsed]));}catch{}
  }

  private markSelection(){
    for(const row of this.tree.querySelectorAll<HTMLElement>('[data-selection-key]')){
      row.classList.toggle('is-active',this.selection.includes(row.dataset.selectionKey!));
      const label=row.querySelector('.tree-label')!;
      if(row.dataset.selectionKey===this.cardId)label.setAttribute('aria-current','true');
      else label.removeAttribute('aria-current');
    }
  }

  private appendCard(list:HTMLUListElement|DocumentFragment,id:string,parentId?:string){
    const card=this.displayed.get(id)!;
    const {item,row,toggle}=this.makeRow(card.title,card.kind);
    const parent=parentId?this.displayed.get(parentId):undefined;
    const manual=!!parent&&parent.memoryChildren.includes(id);
    const related=!!parent&&parent.related.some(target=>target.id===id);
    const relation:CardRelationKey|null=!parent?null:manual?{parentId:parent.id,childId:id,kind:'memory'}
      :related?{parentId:parent.id,childId:id,kind:'related'}:null;
    item.dataset.memoryId=id;
    this.bindCard(row,id,card.kind,relation);
    list.append(item);
    if(card.children.length){
      this.branch(item,toggle,card.title,this.collapsed,id,children=>{
        const rows=card.children.map(child=>this.displayed.get(child)!).filter(Boolean);
        for(const child of sortTreeRows(rows,this.sort))this.appendCard(children,child.id,id);
      });
    }
  }

  private appendRelated(list:HTMLUListElement|DocumentFragment,card:MemoryTreeCard,target:MemoryTreeLink){
    const {item,row,label}=this.makeRow(target.title,target.kind);
    item.classList.add('memory-related');
    const badge=label.querySelector<HTMLElement>('.tree-type');
    if(badge){
      const arrow=document.createElement('span');arrow.className='relation-link-badge';arrow.textContent='↗';arrow.title=t('关联卡片（只用于跳转）');arrow.setAttribute('aria-hidden','true');
      badge.after(arrow);
    }
    label.title=t('{0}（关联卡片，只用于跳转）',target.title);
    this.bindCard(row,target.id,target.kind,{parentId:card.id,childId:target.id,kind:'related'});
    list.append(item);
  }

  private makeRow(title:string,kind?:MemoryTreeLink['kind']){
    const item=document.createElement('li');
    const row=document.createElement('div');row.className='tree-row';if(kind)row.dataset.kind=kind;
    const toggle=document.createElement('button');toggle.type='button';toggle.className='tree-toggle';toggle.disabled=true;
    const label=document.createElement('button');label.type='button';label.className='tree-label';label.title=title;
    const badge=document.createElement('span');badge.setAttribute('aria-hidden','true');
    badge.className='tree-type '+(kind?'tree-type-'+kind:'relation-link-badge');
    badge.textContent=kind==='cloze'?'L':kind?'T':'↗';
    const text=document.createElement('span');text.className='tree-name';text.textContent=title;
    label.append(badge,text);row.append(toggle,label);item.append(row);
    return {item,row,label,toggle};
  }

  private bindCard(row:HTMLElement,id:string,kind:MemoryTreeLink['kind'],relation:CardRelationKey|null){
    const key=relation?.kind==='related'?JSON.stringify([relation.parentId,id]):id;
    row.dataset.selectionKey=key;
    row.dataset.cardId=id;
    row.onclick=event=>{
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
    row.oncontextmenu=event=>{event.preventDefault();this.actions.context(id,kind,relation,event);};
  }

  private branch(item:HTMLLIElement,toggle:HTMLButtonElement,title:string,collapsed:Set<string>,id:string,
    populate:(list:HTMLUListElement)=>void):void{
    const list=document.createElement('ul');
    item.append(list);toggle.disabled=false;
    const update=()=>{
      const open=!collapsed.has(id);
      list.hidden=!open;
      toggle.textContent=open?'−':'+';
      toggle.setAttribute('aria-label',(open?t('收起 '):t('展开 '))+title);
      toggle.setAttribute('aria-expanded',String(open));
      if(open&&!list.hasChildNodes())populate(list);
    };
    const flip=()=>{
      if(!collapsed.delete(id))collapsed.add(id);
      this.saveCollapsed();
      update();
      this.markSelection();
      this.updateExpandButton();
    };
    toggle.onclick=event=>{if(event.detail<=1)flip();};
    update();
  }

  private scrollToCurrent(){
    if(!this.host.open)return;
    const selected=this.tree.querySelector<HTMLElement>('.tree-label[aria-current="true"]');
    if(selected?.closest('ul[hidden]'))return;
    if(!selected)return;
    const bounds=this.listViewport.getBoundingClientRect(),row=selected.getBoundingClientRect();
    if(row.top<bounds.top)this.listViewport.scrollTop+=row.top-bounds.top;
    else if(row.bottom>bounds.bottom)this.listViewport.scrollTop+=row.bottom-bounds.bottom;
  }

  openPicker(id:string,kind:'related'|'memory'='related',onPick?:(targetId:string)=>void){
    this.picker.setAttribute('aria-label',t(kind==='memory'?'先修检测子卡片':'关联卡片'));
    this.input.value='';
    this.confirm.onclick=()=>{
      const candidate=this.candidates[this.activeResult];
      if(!candidate)return;
      this.picker.close();
      if(onPick)onPick(candidate.id);else this.actions.add(id,candidate.id,kind);
    };
    const search=()=>{
      clearTimeout(this.searchTimer);
      this.results.replaceChildren();
      this.candidates=[];
      this.selectResult(-1);
      const version=++this.searchVersion;
      this.searchTimer=setTimeout(()=>void this.search(id,version,kind),120);
    };
    this.input.oninput=search;
    this.input.onkeydown=event=>{
      if(event.isComposing)return;
      const rows=[...this.results.querySelectorAll<HTMLButtonElement>('button')];
      if(!rows.length)return;
      if(event.key==='Enter'){event.preventDefault();return;}
      if(!['ArrowUp','ArrowDown'].includes(event.key))return;
      event.preventDefault();
      this.selectResult(Math.max(0,Math.min(rows.length-1,this.activeResult+(event.key==='ArrowDown'?1:-1))));
      rows[this.activeResult].scrollIntoView({block:'nearest'});
    };
    this.picker.showModal();this.input.focus();search();
  }

  private selectResult(index:number){
    this.activeResult=index;
    this.confirm.disabled=index<0;
    [...this.results.querySelectorAll('button')].forEach((row,i)=>row.classList.toggle('is-active',i===index));
  }

  private async search(id:string,version:number,kind:'related'|'memory'){
    try{
      const cards=await window.reading.request<CardRelationCandidate[]>(kind==='memory'?'searchPrerequisites':'searchRelatedCards',{id,query:this.input.value});
      if(!this.picker.open||version!==this.searchVersion)return;
      this.results.replaceChildren();
      this.candidates=cards;
      for(const [index,card] of cards.entries()){
        const row=document.createElement('button');row.type='button';row.textContent=card.path;
        row.onclick=()=>this.selectResult(index);
        row.ondblclick=()=>this.actions.open(card.id);
        this.results.append(row);
      }
      this.selectResult(cards.length?0:-1);
      if(!cards.length)this.results.textContent=t('没有匹配的卡片');
    }catch(error){
      if(this.picker.open&&version===this.searchVersion)this.actions.error(String(error));
    }
  }
}
