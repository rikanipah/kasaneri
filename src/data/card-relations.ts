import { t } from '../core/i18n';
import { parseCardSearch, prefixClauses, escapeLikeText } from '../core/search-filter';
import type {Anchor,ConvertHighlightInput,CardRelation,CardRelationCandidate,CardRelationKey,MemoryBranch,RelationRole,MemoryTreeLink,MemoryTreeRowItem,MemoryTreeSnapshot} from '../core/model';
import type {Repository} from './database';
import {recordMemoryEvent,recordPrerequisiteRelation,recordRelatedRelation,relatedRoleForOtherEnd,saveRelatedHighlight} from '../sync/memory-ops';

export type MemoryEdge={parentId:string;childId:string;kind?:'sibling'};
export type RestorableRelation=CardRelationKey&{sourceId?:string;anchor?:Anchor|null;relatedRole?:RelationRole};

export class CardRelations {
  constructor(private readonly repository:Repository){}

  list(id:string):CardRelation[]{
    return this.repository.query(`
      SELECT r.parent_id AS parentId,r.child_id AS childId,r.kind,other.title
      FROM card_relations r
      JOIN nodes current ON current.id=? AND current.deleted_at IS NULL AND current.kind<>'folder'
      JOIN nodes other ON other.id=CASE WHEN r.parent_id=current.id THEN r.child_id ELSE r.parent_id END
      WHERE (r.parent_id=current.id OR r.child_id=current.id) AND other.deleted_at IS NULL
      ORDER BY other.title COLLATE NOCASE,other.id
    `).all(id) as unknown as CardRelation[];
  }

  tree(id:string,branch?:MemoryBranch):MemoryTreeSnapshot{
    const current=this.repository.query(`SELECT id,title,kind FROM nodes
      WHERE id=? AND deleted_at IS NULL AND kind<>'folder'`).get(id) as {id:string;title:string;kind:MemoryTreeLink['kind']}|undefined;
    if(!current)return {roots:[],cards:[],rows:[],prerequisites:[]};
    if(branch==='memory')return this.directoryTree(current);
    const asciiFold=(value:string)=>value.replace(/[A-Z]/g,ch=>ch.toLowerCase());
    const compareLinks=(a:MemoryTreeLink,b:MemoryTreeLink)=>{
      const fa=asciiFold(a.title),fb=asciiFold(b.title);
      if(fa!==fb)return fa<fb?-1:1;
      return a.id<b.id?-1:a.id>b.id?1:0;
    };
    const edgeRows=this.repository.query(`
      WITH RECURSIVE up(id,depth) AS (
        SELECT ?,0
        UNION
        SELECT r.parent_id,u.depth+1 FROM card_relations r
        JOIN up u ON r.child_id=u.id
        JOIN nodes p ON p.id=r.parent_id AND p.deleted_at IS NULL AND p.kind<>'folder'
        WHERE r.kind='memory' AND u.depth<32
      ), down(id) AS (
        SELECT id FROM up
        UNION
        SELECT r.child_id FROM card_relations r
        JOIN down d ON r.parent_id=d.id
        JOIN nodes c ON c.id=r.child_id AND c.deleted_at IS NULL AND c.kind<>'folder'
        WHERE r.kind='memory'
      )
      SELECT r.parent_id AS parentId,p.title AS parentTitle,p.kind AS parentKind,
        r.child_id AS childId,c.title AS childTitle,c.kind AS childKind
      FROM card_relations r
      JOIN down d ON d.id=r.parent_id
      JOIN nodes p ON p.id=r.parent_id AND p.deleted_at IS NULL AND p.kind<>'folder'
      JOIN nodes c ON c.id=r.child_id AND c.deleted_at IS NULL AND c.kind<>'folder'
      WHERE r.kind='memory'
      ORDER BY c.title COLLATE NOCASE,c.id
    `).all(id) as Array<{
      parentId:string;parentTitle:string;parentKind:MemoryTreeLink['kind'];
      childId:string;childTitle:string;childKind:MemoryTreeLink['kind'];
    }>;
    const parentsMap=new Map<string,MemoryTreeLink[]>();
    const childrenMap=new Map<string,MemoryTreeLink[]>();
    const loadedChildren=new Set<string>([id]);
    for(const row of edgeRows){
      loadedChildren.add(row.parentId);
      loadedChildren.add(row.childId);
      const childLink:MemoryTreeLink={id:row.childId,title:row.childTitle,kind:row.childKind};
      const children=childrenMap.get(row.parentId)??[];
      children.push(childLink);
      childrenMap.set(row.parentId,children);
      const parentLink:MemoryTreeLink={id:row.parentId,title:row.parentTitle,kind:row.parentKind};
      const parents=parentsMap.get(row.childId)??[];
      parents.push(parentLink);
      parentsMap.set(row.childId,parents);
    }
    for(const parents of parentsMap.values())parents.sort(compareLinks);
    const parentsOf=(cardId:string)=>parentsMap.get(cardId)??[];
    const childrenOf=(cardId:string)=>childrenMap.get(cardId)??[];
    const relatedRows=branch&&branch!=='related'?[]:this.repository.query(`
      SELECT other.id,other.title,other.kind,r.parent_id AS firstId,r.related_role AS canonicalRole FROM card_relations r
      JOIN nodes other ON other.id=CASE WHEN r.parent_id=? THEN r.child_id ELSE r.parent_id END
      WHERE r.kind='related' AND (r.parent_id=? OR r.child_id=?)
        AND other.deleted_at IS NULL AND other.kind<>'folder'
      ORDER BY other.title COLLATE NOCASE,other.id`).all(id,id,id) as unknown as Array<MemoryTreeLink&{firstId:string;canonicalRole:RelationRole|null}>;
    const related=relatedRows.map(({firstId,canonicalRole,...card})=>({...card,relatedRole:canonicalRole?
      (firstId===id?canonicalRole:relatedRoleForOtherEnd(canonicalRole)):undefined}));
    const dependencies=branch&&branch!=='prerequisite'?[]:this.repository.query(`
      SELECT n.id,n.title,n.kind,o.dependent_id=? AS requires
      FROM card_dependency_overrides o
      JOIN nodes n ON n.id=CASE WHEN o.dependent_id=? THEN o.prerequisite_id ELSE o.dependent_id END
      WHERE o.mode='require' AND (o.dependent_id=? OR o.prerequisite_id=?)
        AND n.deleted_at IS NULL AND n.kind<>'folder'
      ORDER BY n.title COLLATE NOCASE,n.id`).all(id,id,id,id) as unknown as Array<MemoryTreeLink&{requires:number}>;
    if(branch==='related'||branch==='prerequisite'){
      const links:MemoryTreeRowItem[]=branch==='related'?related.map(({relatedRole,...card})=>{
        const [parentId,childId]=[id,card.id].sort();
        return {...card,relatedRole,key:'related:'+card.id,role:relatedRole??'related',depth:0,arrow:true,
          relation:{parentId,childId,kind:'related'}};
      }):dependencies.map(({requires,...card})=>{
        const role=requires?'child':'parent';
        return {...card,key:'prerequisite:'+role+':'+card.id,role,depth:0,arrow:false,relation:null,
          prerequisiteRole:role,prerequisiteDirection:requires?'requires':'requiredBy'};
      });
      const children=links.filter(row=>row.role==='child').map(row=>({...row,depth:1}));
      const rows:MemoryTreeRowItem[]=[...links.filter(row=>row.role==='parent'),
        {...current,key:'current:'+id,role:'current',depth:0,arrow:false,relation:null},...children,
        ...links.filter(row=>row.role!=='parent'&&row.role!=='child')];
      const rowChildren=(cardId:string)=>cardId===id?children.map(row=>row.id):[];
      const cards=rows.map(({id:cardId,title,kind})=>({id:cardId,title,kind,onPath:cardId===id,
        children:rowChildren(cardId),memoryChildren:[],related:cardId===id?related.map(({id,title,kind})=>({id,title,kind})):[]}));
      return {roots:[id],cards,rows,prerequisites:dependencies.filter(card=>card.requires).map(card=>card.id)};
    }
    const directParents=parentsOf(id),directChildren=childrenOf(id);
    const parentIds=new Set(directParents.map(card=>card.id));
    const childIds=new Set(directChildren.map(card=>card.id));
    const sharedParents=directParents.flatMap(parent=>childrenOf(parent.id));
    const explicitSiblings=this.repository.query(`
      SELECT n.id,n.title,n.kind FROM card_relations r
      JOIN nodes n ON n.id=CASE WHEN r.parent_id=? THEN r.child_id ELSE r.parent_id END
      WHERE r.kind='sibling' AND (r.parent_id=? OR r.child_id=?)
        AND n.deleted_at IS NULL AND n.kind<>'folder'
      ORDER BY n.title COLLATE NOCASE,n.id`).all(id,id,id) as unknown as MemoryTreeLink[];
    const siblings=[...sharedParents,...explicitSiblings]
      .filter(card=>card.id!==id&&!parentIds.has(card.id)&&!childIds.has(card.id));
    const siblingIds=new Set(siblings.map(card=>card.id));
    const dependencyById=new Map(dependencies.map(card=>[card.id,card]));

    let root:MemoryTreeLink={id:current.id,title:current.title,kind:current.kind};
    const seenUp=new Set([current.id]);

    const focusPath=new Set([current.id]);
    for(let depth=0;depth<32;depth++){
      const parent=parentsOf(root.id)[0];
      if(!parent||seenUp.has(parent.id))break;
      seenUp.add(parent.id);root=parent;focusPath.add(parent.id);
    }
    const relatedIds=new Set(related.map(row=>row.id));
    const rows:MemoryTreeRowItem[]=[];
    const addRow=(card:MemoryTreeLink,key:string,depth:number,role:MemoryTreeRowItem['role'],parentId?:string)=>{
      const dependency=dependencyById.get(card.id);
      const prerequisiteDirection=dependency?(dependency.requires?'requires':'requiredBy'):undefined;
      const prerequisiteRole=dependency?(dependency.requires?'child':'parent'):undefined;
      const [a,b]=[id,card.id].sort();
      rows.push({key,id:card.id,title:card.title,kind:card.kind,role,depth,parentId,prerequisiteRole,prerequisiteDirection,
        arrow:relatedIds.has(card.id),relation:relatedIds.has(card.id)?{parentId:a,childId:b,kind:'related'}:null});
    };

    const seenCards=new Set<string>();

    const walk=(card:MemoryTreeLink,path:string,depth:number,restricted:boolean,parentId?:string,descendant=false)=>{
      const key=path+'/'+card.id;
      if(seenCards.has(card.id))return;
      seenCards.add(card.id);
      const role=card.id===id?'current':parentIds.has(card.id)||focusPath.has(card.id)?'parent'
        :childIds.has(card.id)||descendant?'child':siblingIds.has(card.id)?'sibling':'branch';
      addRow(card,card.id===id?'current:'+id:key,depth,role,parentId);
      const next=card.id===current.id?false:restricted||(relatedIds.has(card.id)&&card.id!==current.id);
      for(const child of childrenOf(card.id)){
        if(next&&!focusPath.has(child.id)){
          if(siblingIds.has(child.id)&&!seenCards.has(child.id)){
            addRow(child,key+'/'+child.id,depth+1,'sibling',card.id);
            seenCards.add(child.id);
          }
          continue;
        }
        walk(child,key,depth+1,next,card.id,descendant||card.id===id);
      }
    };
    walk(root,'',0,false);
    const focusIndex=rows.findIndex(row=>row.id===id);
    const focusDepth=rows[focusIndex]?.depth??0;
    const addMissing=(targets:MemoryTreeLink[],role:MemoryTreeRowItem['role'],depth:number,insertAt?:number)=>{
      for(const target of targets){
        if(seenCards.has(target.id))continue;
        addRow(target,role+':'+target.id,depth,role);
        seenCards.add(target.id);
        if(insertAt!==undefined) rows.splice(insertAt++,0,rows.pop()!);
      }
    };
    addMissing([...directParents,...dependencies.filter(card=>card.requires&&!childIds.has(card.id)&&!siblingIds.has(card.id))],
      'parent',0,0);
    let childEnd=rows.findIndex(row=>row.id===id)+1;
    while(childEnd<rows.length&&rows[childEnd].depth>focusDepth)childEnd++;
    addMissing([...directChildren,...dependencies.filter(card=>!card.requires&&!parentIds.has(card.id)&&!siblingIds.has(card.id))],
      'child',focusDepth+1,childEnd);
    addMissing(siblings,'sibling',focusDepth);
    addMissing(related,'related',focusDepth);
    const extraIds=[...new Set(rows.map(row=>row.id).filter(cardId=>!loadedChildren.has(cardId)))];
    if(extraIds.length){
      const extraRows=this.repository.query(`
        SELECT r.parent_id AS parentId,n.id,n.title,n.kind
        FROM card_relations r JOIN nodes n ON n.id=r.child_id
        WHERE r.kind='memory' AND r.parent_id IN(SELECT value FROM json_each(?))
          AND n.deleted_at IS NULL AND n.kind<>'folder'
        ORDER BY n.title COLLATE NOCASE,n.id
      `).all(JSON.stringify(extraIds)) as unknown as Array<MemoryTreeLink&{parentId:string}>;
      for(const {parentId,...child} of extraRows){
        const list=childrenMap.get(parentId)??[];
        list.push(child);
        childrenMap.set(parentId,list);
      }
    }
    const cards=rows.map(row=>{
      const children=childrenOf(row.id).map(child=>child.id);
      return {id:row.id,title:row.title,kind:row.kind,onPath:row.id===id,
        children,memoryChildren:children,related:row.id===id?related.map(({id,title,kind})=>({id,title,kind})):[]};
    });
    return {roots:[root.id],cards,rows,prerequisites:dependencies.filter(card=>card.requires).map(card=>card.id)};
  }

  private directoryTree(current:MemoryTreeLink):MemoryTreeSnapshot{
    const id=current.id;
    const ancestors=this.repository.path(id).filter(node=>node.kind!=='folder'&&node.id!==id);
    const relatives=this.repository.query(`
      WITH RECURSIVE descendants(id,title,kind,parentId,depth) AS (
        SELECT id,title,kind,parent_id,1 FROM nodes WHERE parent_id=? AND deleted_at IS NULL AND kind<>'folder'
        UNION ALL
        SELECT n.id,n.title,n.kind,n.parent_id,d.depth+1 FROM descendants d JOIN nodes n ON n.parent_id=d.id
        WHERE n.deleted_at IS NULL AND n.kind<>'folder'
      )
      SELECT id,title,kind,parentId,depth,'child' AS role FROM descendants
      UNION ALL
      SELECT n.id,n.title,n.kind,NULL,0,'sibling' FROM nodes n JOIN nodes c ON c.id=?
      WHERE ? AND n.parent_id=c.parent_id AND n.id<>c.id AND n.deleted_at IS NULL AND n.kind<>'folder'
      ORDER BY depth,title COLLATE NOCASE,id
    `).all(id,id,Number(ancestors.length>0)) as unknown as Array<MemoryTreeLink&{parentId:string|null;depth:number;role:'child'|'sibling'}>;
    const row=(card:MemoryTreeLink,role:MemoryTreeRowItem['role'],depth:number,parentId?:string):MemoryTreeRowItem=>
      ({id:card.id,title:card.title,kind:card.kind,key:role+':'+card.id,role,depth,parentId,arrow:false,relation:null});
    const rows=[...ancestors.map((card,index)=>row(card as MemoryTreeLink,'parent',index,ancestors[index-1]?.id)),
      row(current,'current',0),...relatives.map(card=>row(card,card.role,card.depth,
        card.parentId===id?undefined:card.parentId??undefined))];
    const children=new Map<string,string[]>();
    for(const card of relatives){
      if(!card.parentId)continue;
      const list=children.get(card.parentId)??[];
      list.push(card.id);children.set(card.parentId,list);
    }
    const cards=rows.map(card=>({id:card.id,title:card.title,kind:card.kind,onPath:card.id===id,
      children:children.get(card.id)??[],memoryChildren:[],related:[]}));
    return {roots:[ancestors[0]?.id??id],cards,rows,prerequisites:[]};
  }

  createChild(id:string,title:string,kind?:MemoryTreeLink['kind']){
    const parent=this.repository.getNode(id);
    if(!parent||parent.kind==='folder'||!parent.folderId)throw Error(t('卡片或所属文件夹不存在。'));
    if(typeof title!=='string'||!title.trim())throw Error(t('名称不能为空。'));

    return this.repository.create({parentId:id,kind:kind??parent.kind,title},node=>{
      this.insert({parentId:id,childId:node.id,kind:'memory'});
    });
  }

  addMemoryChild(id:string,targetId:string,requirePrerequisite:boolean|'parent'=false):boolean{
    if(typeof id!=='string'||typeof targetId!=='string'||id===targetId)throw Error(t('请选择另一张检测卡片。'));
    return this.repository.transaction(()=>{
      const parent=this.repository.getNode(id),child=this.repository.getNode(targetId);
      if(!parent||parent.kind==='folder'||!child||child.kind==='folder')throw Error(t('卡片不存在。'));

      const existing=this.repository.query("SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='memory'").get(id,targetId);
      if(!existing&&this.memoryPathExists(targetId,id))
        throw Error(t('两张卡片不能互为子卡片，这会形成循环。'));
      const [prerequisiteId,dependentId]=requirePrerequisite==='parent'?[id,targetId]:[targetId,id];
      const prerequisiteAdded=!!requirePrerequisite&&this.requireMemoryPrerequisite(prerequisiteId,dependentId);
      const added=!existing&&this.insert({parentId:id,childId:targetId,kind:'memory'});
      return added||prerequisiteAdded;
    });
  }

  addPrerequisite(id:string,targetId:string,role:'parent'|'child'):boolean{
    if(id===targetId)throw Error(t('请选择另一张卡片。'));
    const card=this.repository.getNode(id),target=this.repository.getNode(targetId);
    if(!card||card.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
    return role==='child'?this.requireMemoryPrerequisite(targetId,id):this.requireMemoryPrerequisite(id,targetId);
  }

  private requireMemoryPrerequisite(prerequisiteId:string,dependentId:string):boolean{
    const required=this.repository.query(
      "SELECT 1 FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=? AND mode='require'").get(prerequisiteId,dependentId);
    if(required)return false;
    const loop=this.repository.query(`WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
      SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
    ), descendants(id) AS (
      VALUES (?) UNION SELECT edges.dependentId FROM edges JOIN descendants ON edges.prerequisiteId=descendants.id
    )
    SELECT EXISTS(SELECT 1 FROM descendants WHERE id=?) AS loop`).get(dependentId,prerequisiteId);
    if(loop?.loop)throw Error(t('这条先修关系会形成循环。'));
    this.repository.query(`INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,'require','manual')
      ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode='require',origin='manual'`).run(prerequisiteId,dependentId);
    recordPrerequisiteRelation(this.repository,dependentId,prerequisiteId);
    return true;
  }

  addHighlightMemoryRelation({sourceId,focusId,targetId,section,kind,role}:{sourceId:string;focusId:string;targetId:string;section:'question'|'answer';kind:'related'|'prerequisite'|'memory';role:'parent'|'sibling'|'child'}):boolean{
    return this.repository.transaction(()=>{
      const focus=this.repository.getNode(focusId);
      if(!focus||focus.kind==='folder')throw Error(t('卡片不存在。'));
      if(focusId===targetId)throw Error(t('请选择另一张卡片。'));
      if(!this.repository.anchors(sourceId).some(entry=>entry.id===targetId&&(entry.anchor.section??'question')===section))
        throw Error(t('高亮已变化，请重新选择。'));

      if(kind==='related')return this.addRelated(focusId,targetId,role);
      if(kind==='prerequisite'){
        if(role==='sibling')throw Error(t('无效的卡片关系。'));
        return this.addPrerequisite(focusId,targetId,role);
      }
      return !!this.addMemoryRelation(focusId,targetId,role);
    });
  }

  addMemoryRelation(id:string,targetId:string,role:RelationRole):MemoryEdge|null{
    if(role==='sibling'){
      if(id===targetId)throw Error(t('请选择另一张卡片。'));
      const card=this.repository.getNode(id),target=this.repository.getNode(targetId);
      if(!card||card.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
      if(this.memoryPathExists(id,targetId)||this.memoryPathExists(targetId,id))
        throw Error(t('这两张卡片已有关联树上下级关系。'));
      const [parentId,childId]=[id,targetId].sort();
      const edge={parentId,childId,kind:'sibling'} as const;
      return this.insert(edge)?edge:null;
    }
    const [parentId,childId]=role==='parent'?[targetId,id]:[id,targetId];
    return this.addMemoryChild(parentId,childId)?{parentId,childId}:null;
  }

  moveMemoryChild(childId:string,parentId:string):{changed:boolean;before:MemoryEdge[];after:MemoryEdge[]}{
    if(typeof childId!=='string'||typeof parentId!=='string'||childId===parentId)throw Error(t('请选择另一张卡片。'));
    return this.repository.transaction(()=>{
      const parent=this.repository.getNode(parentId),child=this.repository.getNode(childId);
      if(!parent||parent.kind==='folder'||!child||child.kind==='folder')throw Error(t('卡片不存在。'));

      if(this.memoryPathExists(childId,parentId))throw Error(t('两张卡片不能互为子卡片，这会形成循环。'));
      const stale=this.repository.query("SELECT parent_id AS parentId FROM card_relations WHERE child_id=? AND kind='memory'")
        .all(childId) as unknown as Array<{parentId:string}>;
      const nodes=new Set<string>([childId,parentId]);
      for(const row of stale)nodes.add(row.parentId);
      const before=this.memoryEdgesAmong(nodes);
      let changed=this.clearMemorySiblings(childId);
      for(const row of stale){
        if(row.parentId===parentId)continue;
        this.repository.query("DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind='memory'").run(row.parentId,childId);
        recordMemoryEvent(this.repository,{scope:'relation',a:row.parentId,b:childId,state:'off',payload:{kind:'memory'}});
        changed=true;
      }
      if(!stale.some(row=>row.parentId===parentId))changed=this.insert({parentId,childId,kind:'memory'})||changed;
      return {changed,before,after:this.memoryEdgesAmong(nodes)};
    });
  }

  dropMemorySibling(draggedId:string,targetId:string,preferredParentId?:string):{changed:boolean;before:MemoryEdge[];after:MemoryEdge[]}{
    return this.repository.transaction(()=>{
      const dragged=this.repository.getNode(draggedId),target=this.repository.getNode(targetId);
      if(!dragged||dragged.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
      if(draggedId===targetId)throw Error(t('请选择另一张卡片。'));
      const parents=(id:string)=>this.repository.query(`
        SELECT r.parent_id AS id FROM card_relations r JOIN nodes n ON n.id=r.parent_id
        WHERE r.kind='memory' AND r.child_id=? AND n.deleted_at IS NULL AND n.kind<>'folder'
        ORDER BY n.title COLLATE NOCASE,n.id`).all(id).map(row=>String(row.id));
      const targetParents=parents(targetId);
      const targetParent=preferredParentId&&targetParents.includes(preferredParentId)?preferredParentId:targetParents[0];
      if(targetParent&&!this.memoryPathExists(draggedId,targetParent))return this.moveMemoryChild(draggedId,targetParent);

      const draggedParent=targetParent?parents(draggedId)[0]:undefined;
      const ids=new Set([draggedId,targetId]);
      const before=this.memoryEdgesAmong(ids);
      let changed=false;
      if(draggedParent){
        changed=this.moveMemoryChild(targetId,draggedParent).changed;
      }else{
        const rootId=targetParent?targetId:draggedId;
        const directParents=this.repository.query("SELECT parent_id AS id FROM card_relations WHERE kind='memory' AND child_id=?").all(rootId);
        for(const parent of directParents)
          changed=this.deleteEdge({parentId:String(parent.id),childId:rootId,kind:'memory'})||changed;
        const [parentId,childId]=[draggedId,targetId].sort();
        changed=this.insert({parentId,childId,kind:'sibling'})||changed;
      }
      return {changed,before,after:this.memoryEdgesAmong(ids)};
    });
  }

  private clearMemorySiblings(id:string):boolean{
    const siblings=this.repository.query(`
      SELECT parent_id AS parentId,child_id AS childId FROM card_relations
      WHERE kind='sibling' AND (parent_id=? OR child_id=?)`).all(id,id) as unknown as MemoryEdge[];
    let changed=false;
    for(const edge of siblings)changed=this.deleteEdge({...edge,kind:'sibling'})||changed;
    return changed;
  }

  dropMemoryChild(draggedId:string,targetId:string):{swapped:boolean;changed:boolean;before:MemoryEdge[];after:MemoryEdge[]}{
    if(typeof draggedId!=='string'||typeof targetId!=='string'||draggedId===targetId)throw Error(t('请选择另一张卡片。'));
    const dragged=this.repository.getNode(draggedId),target=this.repository.getNode(targetId);
    if(!dragged||dragged.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
    if(!this.memoryPathExists(draggedId,targetId)){

      const moved=this.moveMemoryChild(draggedId,targetId);
      return {swapped:false,changed:moved.changed,before:moved.before,after:moved.after};
    }
    return {swapped:true,changed:true,...this.swapMemoryParentChild(draggedId,targetId)};
  }

  dropMemoryParent(draggedId:string,targetId:string):{swapped:boolean;changed:boolean;before:MemoryEdge[];after:MemoryEdge[]}{
    if(typeof draggedId!=='string'||typeof targetId!=='string'||draggedId===targetId)throw Error(t('请选择另一张卡片。'));
    const dragged=this.repository.getNode(draggedId),target=this.repository.getNode(targetId);
    if(!dragged||dragged.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
    if(!this.memoryPathExists(targetId,draggedId)){
      const moved=this.moveMemoryChild(targetId,draggedId);
      return {swapped:false,changed:moved.changed,before:moved.before,after:moved.after};
    }
    return {swapped:true,changed:true,...this.swapMemoryParentChild(targetId,draggedId)};
  }

  private swapMemoryParentChild(parentId:string,childId:string):{before:MemoryEdge[];after:MemoryEdge[]}{
    return this.repository.transaction(()=>{
      const parents=this.repository.query("SELECT parent_id AS parentId FROM card_relations WHERE child_id=? AND kind='memory'")
        .all(parentId) as unknown as Array<{parentId:string}>;
      const children=this.repository.query("SELECT child_id AS childId FROM card_relations WHERE parent_id=? AND kind='memory'")
        .all(parentId) as unknown as Array<{childId:string}>;
      const childParents=this.repository.query("SELECT parent_id AS parentId FROM card_relations WHERE child_id=? AND kind='memory'")
        .all(childId) as unknown as Array<{parentId:string}>;
      const nodes=new Set<string>([parentId,childId]);
      for(const row of parents)nodes.add(row.parentId);
      for(const row of children)nodes.add(row.childId);
      for(const row of childParents)nodes.add(row.parentId);
      const before=this.memoryEdgesAmong(nodes);
      this.clearMemorySiblings(parentId);
      this.clearMemorySiblings(childId);

      for(const row of childParents)this.remove(childId,{parentId:row.parentId,childId,kind:'memory'});
      for(const parent of parents)this.insert({parentId:parent.parentId,childId,kind:'memory'});

      const promoteTo=parents.length?parents.map(parent=>parent.parentId):[childId];
      for(const row of children){
        if(row.childId===childId)continue;
        this.remove(parentId,{parentId,childId:row.childId,kind:'memory'});
        for(const target of promoteTo)this.insert({parentId:target,childId:row.childId,kind:'memory'});
      }

      for(const parent of parents)this.remove(parentId,{parentId:parent.parentId,childId:parentId,kind:'memory'});
      if(this.memoryPathExists(parentId,childId))throw Error(t('两张卡片不能互为子卡片，这会形成循环。'));
      this.insert({parentId:childId,childId:parentId,kind:'memory'});
      return {before,after:this.memoryEdgesAmong(nodes)};
    });
  }

  restoreMemoryEdges(before:MemoryEdge[],after:MemoryEdge[]):boolean{
    return this.repository.transaction(()=>{
      const key=(edge:MemoryEdge)=>JSON.stringify([edge.parentId,edge.childId,edge.kind]);
      const beforeKeys=new Set(before.map(key));
      let changed=false;
      for(const edge of after)
        if(!beforeKeys.has(key(edge)))changed=this.remove(edge.parentId,{...edge,kind:edge.kind??'memory'})||changed;
      for(const edge of before)changed=(edge.kind==='sibling'?this.insert({...edge,kind:'sibling'})
        :this.addMemoryChild(edge.parentId,edge.childId))||changed;
      return changed;
    });
  }

  memoryEdges(ids:string[]):MemoryEdge[]{
    return this.memoryEdgesAmong(new Set(ids.filter(id=>typeof id==='string')));
  }

  private memoryPathExists(from:string,to:string):boolean{
    return Boolean(this.repository.query(`WITH RECURSIVE d(id) AS (
      SELECT ? UNION
      SELECT r.child_id FROM card_relations r JOIN d ON r.parent_id=d.id WHERE r.kind='memory'
    ) SELECT EXISTS(SELECT 1 FROM d WHERE id=?) AS hit`).get(from,to)?.hit);
  }

  private memoryEdgesAmong(ids:Set<string>):MemoryEdge[]{
    const list=[...ids];
    if(!list.length)return [];
    const marks=list.map(()=>'?').join(',');
    const edges=this.repository.query(`SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations
      WHERE kind IN ('memory','sibling') AND (parent_id IN (${marks}) OR child_id IN (${marks}))
      ORDER BY parent_id,child_id,kind`).all(...list,...list) as unknown as Array<CardRelationKey>;
    return edges.map(({parentId,childId,kind})=>kind==='sibling'?{parentId,childId,kind}:{parentId,childId});
  }

  convertHighlight(input:ConvertHighlightInput):boolean{
    return this.repository.transaction(()=>{
      const {sourceId,targetId,relation}=input;
      if(sourceId===targetId||!['parent','sibling','child'].includes(relation))throw Error(t('无效的卡片关系。'));
      const source=this.repository.getNode(sourceId),target=this.repository.getNode(targetId);
      if(!source||source.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
      if(source.revision!==input.revision)throw Error(t('来源正文已改变，请重新选择。'));
      const [a,b]=[sourceId,targetId].sort();
      const existing=this.repository.query("SELECT source_id,anchor FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'").get(a,b);
      const raw=input.directed&&existing?.source_id===sourceId
        ?existing.anchor:!input.directed&&(target.sourceId??target.parentId)===sourceId?target.anchor:null;
      const anchor=(typeof raw==='string'?JSON.parse(raw):raw) as Anchor|null;
      if(!anchor||(anchor.section??'question')!==input.section)throw Error(t('高亮已变化，请重新选择。'));
      if(!input.directed&&existing?.anchor&&existing.source_id!==sourceId)
        throw Error(t('两张卡已有反向高亮，请先移除该高亮。'));

      if(input.directed)return this.addRelated(sourceId,targetId,relation);
      saveRelatedHighlight(this.repository,sourceId,targetId,{...anchor,highlight:'related'},relation);
      this.repository.query('UPDATE nodes SET anchor=NULL,updated_at=? WHERE id=?')
        .run(new Date().toISOString(),targetId);
      return true;
    });
  }

  addRelated(id:string,targetId:string,role?:RelationRole):boolean{
    if(typeof id!=='string'||typeof targetId!=='string'||id===targetId)throw Error(t('请选择另一张卡片。'));
    return this.repository.transaction(()=>{
      const card=this.repository.getNode(id),target=this.repository.getNode(targetId);
      if(!card||card.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
      const [parentId,childId]=[id,targetId].sort();
      const canonicalRole=role&&id!==parentId?relatedRoleForOtherEnd(role):role;
      const changed=this.repository.query(`INSERT INTO card_relations(parent_id,child_id,kind,related_role)
        VALUES(?,?,'related',?) ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET related_role=excluded.related_role
        WHERE excluded.related_role IS NOT NULL AND related_role IS NOT excluded.related_role`)
        .run(parentId,childId,canonicalRole??null).changes;
      if(changed)recordRelatedRelation(this.repository,parentId,childId);
      return Number(changed)>0;
    });
  }

  removeCurrent(id:string):{removed:RestorableRelation[];promoted:CardRelationKey[]}{
    return this.repository.transaction(()=>{
      const edges=this.repository.query(`SELECT parent_id AS parentId,child_id AS childId,kind,source_id AS sourceId,anchor,related_role AS relatedRole
        FROM card_relations WHERE parent_id=? OR child_id=?`)
        .all(id,id) as unknown as Array<CardRelationKey&{sourceId:string|null;anchor:string|null;relatedRole:RelationRole|null}>;
      const removed:RestorableRelation[]=[];
      for(const {sourceId,anchor,relatedRole,...edge} of edges){
        const saved:RestorableRelation={...edge,...(relatedRole?{relatedRole}:{}),
          ...(sourceId?{sourceId,anchor:anchor?JSON.parse(anchor) as Anchor:null}:{})};
        if(this.remove(id,edge))removed.push(saved);
      }
      return {removed,promoted:[]};
    });
  }

  restore(removed:RestorableRelation[],promoted:CardRelationKey[]):boolean{
    return this.repository.transaction(()=>{
      let changed=false;
      for(const edge of promoted)changed=this.deleteEdge(edge)||changed;
      for(const edge of removed){
        const {parentId,childId,kind,sourceId,anchor,relatedRole}=edge;
        if(kind==='memory'){
          changed=this.addMemoryChild(parentId,childId)||changed;
        }else if(kind==='sibling'){
          changed=this.restoreMemoryEdges([{parentId,childId,kind}],[])||changed;
        }else if(sourceId){
          const targetId=sourceId===parentId?childId:parentId;
          const source=this.repository.getNode(sourceId),target=this.repository.getNode(targetId);
          if(!source||source.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
          const [a,b]=[parentId,childId].sort();
          if(!this.repository.query("SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'").get(a,b)){
            saveRelatedHighlight(this.repository,sourceId,targetId,anchor??null,
              relatedRole&&sourceId!==a?relatedRoleForOtherEnd(relatedRole):relatedRole);
            changed=true;
          }
        }else{
          changed=this.addRelated(parentId,childId,relatedRole)||changed;
        }
      }
      return changed;
    });
  }

  removeAll(id:string):number{
    return this.repository.transaction(()=>{
      const subtree=(this.repository.query(`WITH RECURSIVE branch(id) AS (
          SELECT ?
          UNION SELECT r.child_id FROM card_relations r JOIN branch b ON r.parent_id=b.id WHERE r.kind='memory'
        ) SELECT id FROM branch`).all(id) as Array<{id:string}>).map(row=>String(row.id));
      const payload=JSON.stringify(subtree);
      const edges=this.repository.query(`SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations
        WHERE parent_id IN (SELECT value FROM json_each(?)) OR child_id IN (SELECT value FROM json_each(?))`).all(payload,payload) as unknown as CardRelationKey[];
      return edges.filter(edge=>this.deleteEdge(edge)).length;
    });
  }

  private deleteEdge({parentId,childId,kind}:CardRelationKey):boolean{
    const [a,b]=kind==='memory'?[parentId,childId]:[parentId,childId].sort();
    const changes=Number(this.repository.query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?')
      .run(a,b,kind).changes);
    if(changes)recordMemoryEvent(this.repository,{scope:'relation',a,b,state:'off',payload:{kind}});
    return changes>0;
  }

  remove(id:string,{parentId,childId,kind}:CardRelationKey):boolean{
    if((id!==parentId&&id!==childId)||!['memory','related','sibling'].includes(kind))throw Error(t('无效的卡片关系。'));
    if(kind!=='memory'&&parentId>childId)[parentId,childId]=[childId,parentId];
    return this.repository.transaction(()=>{
      const changes=Number(this.repository.query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?')
        .run(parentId,childId,kind).changes);
      if(changes)recordMemoryEvent(this.repository,{scope:'relation',a:parentId,b:childId,state:'off',payload:{kind}});
      return changes>0;
    });
  }

  private insert({parentId,childId,kind}:CardRelationKey):boolean{

    const changes=Number(this.repository.query('INSERT INTO card_relations(parent_id,child_id,kind) VALUES (?,?,?) ON CONFLICT DO NOTHING')
      .run(parentId,childId,kind).changes);

    if(changes)recordMemoryEvent(this.repository,{scope:'relation',a:parentId,b:childId,state:'on',payload:{kind}});
    return changes>0;
  }

  search(id:string,query:string,onlyTests=false,scope:'all'|'parent'|'child'|'sibling'='all'):CardRelationCandidate[]{
    const parsed=parseCardSearch(query);
    const keyword=parsed.text.slice(0,240).trim().toLowerCase();
    const segments=keyword.split('/').map(segment=>segment.trim()).filter(Boolean);
    let scopeClause='';
    const scopeArgs:string[]=[];
    if(scope!=='all'){
      const node=this.repository.getNode(id);
      if(!node)return [];
      if(scope==='parent'){
        if(!node.parentId)return [];
        scopeClause=' AND id=?';scopeArgs.push(node.parentId);
      }else if(scope==='child'){
        scopeClause=' AND parent_id=?';scopeArgs.push(id);
      }else{

        const parentId=node.parentId;
        if(parentId){scopeClause=' AND parent_id=?';scopeArgs.push(parentId);}
        else scopeClause=' AND parent_id IS NULL';
      }
    }
    if(keyword.includes('/')&&segments.length){
      const pathPattern='%'+segments.map(escapeLikeText).join('% / %')
        +(keyword.endsWith('/')?'% / %':'%');

      const {clauses,args}=prefixClauses(parsed,'paths');
      const filter=clauses.map(clause=>' AND '+clause).join('');

      return this.repository.query(`
        WITH RECURSIVE paths(id,parent_id,kind,position,path) AS (
          SELECT id,parent_id,kind,position,title FROM nodes WHERE parent_id IS NULL AND deleted_at IS NULL
          UNION ALL
          SELECT n.id,n.parent_id,n.kind,n.position,paths.path||' / '||n.title
          FROM paths JOIN nodes n ON n.parent_id=paths.id AND n.deleted_at IS NULL
        )
        SELECT id,path FROM paths
        WHERE id<>? AND kind<>'folder' AND (NOT ? OR kind='cloze')${filter}${scopeClause} AND lower(path) LIKE ? ESCAPE '\\'
        ORDER BY position DESC,id DESC LIMIT 40
      `).all(id,onlyTests?1:0,...args,...scopeArgs,pathPattern) as unknown as CardRelationCandidate[];
    }

    const {clauses,args}=prefixClauses(parsed,'nodes');
    const filter=clauses.map(clause=>' AND '+clause).join('');
    const titleClause=keyword?' AND instr(lower(title),?)>0':'';
    return this.repository.query(`
      WITH RECURSIVE candidates AS MATERIALIZED (
        SELECT id,parent_id,title,position FROM nodes
        WHERE deleted_at IS NULL AND kind<>'folder' AND id<>? AND (NOT ? OR kind='cloze')${filter}${scopeClause}${titleClause}
        ORDER BY position DESC,id DESC LIMIT 40
      ), paths(id,parent_id,path) AS (
        SELECT id,parent_id,title FROM candidates
        UNION ALL
        SELECT paths.id,n.parent_id,n.title||' / '||paths.path
        FROM paths JOIN nodes n ON n.id=paths.parent_id AND n.deleted_at IS NULL
      )
      SELECT paths.id,paths.path FROM paths JOIN candidates USING(id)
      WHERE paths.parent_id IS NULL
      ORDER BY candidates.position DESC,candidates.id DESC
    `).all(id,onlyTests?1:0,...args,...scopeArgs,...(keyword?[keyword]:[])) as unknown as CardRelationCandidate[];
  }
}
