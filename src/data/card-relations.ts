import { t } from '../core/i18n';
import { parseCardSearch, prefixClauses, escapeLikeText } from '../core/search-filter';
import type {Anchor,ConvertHighlightInput,CardRelation,CardRelationCandidate,CardRelationKey,MemoryTreeCard,MemoryTreeLink,MemoryTreeRowItem,MemoryTreeSnapshot} from '../core/model';
import type {Repository} from './database';
import {recordMemoryEvent,saveRelatedHighlight} from '../sync/memory-ops';

interface MemoryTreeRow extends MemoryTreeLink {
  role:'current'|'parent'|'child'|'related';
  manual:number;
}

export type MemoryEdge={parentId:string;childId:string};
export type RestorableRelation=CardRelationKey&{sourceId?:string;anchor?:Anchor|null};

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

  tree(id:string):MemoryTreeSnapshot{
    const current=this.repository.query(`SELECT id,title,kind FROM nodes
      WHERE id=? AND deleted_at IS NULL AND kind<>'folder'`).get(id) as {id:string;title:string;kind:MemoryTreeRow['kind']}|undefined;
    if(!current)return {roots:[],cards:[],rows:[],prerequisites:[]};
    const parentsOf=(cardId:string)=>this.repository.query(`
      SELECT n.id,n.title,n.kind FROM card_relations r JOIN nodes n ON n.id=r.parent_id
      WHERE r.kind='memory' AND r.child_id=? AND n.deleted_at IS NULL AND n.kind<>'folder'
      ORDER BY n.title COLLATE NOCASE,n.id`).all(cardId) as unknown as MemoryTreeLink[];
    const childrenOf=(cardId:string)=>this.repository.query(`
      SELECT n.id,n.title,n.kind FROM card_relations r JOIN nodes n ON n.id=r.child_id
      WHERE r.kind='memory' AND r.parent_id=? AND n.deleted_at IS NULL AND n.kind<>'folder'
      ORDER BY n.title COLLATE NOCASE,n.id`).all(cardId) as unknown as MemoryTreeLink[];
    const relatedRows=this.repository.query(`
      SELECT other.id,other.title,other.kind FROM card_relations r
      JOIN nodes other ON other.id=CASE WHEN r.parent_id=? THEN r.child_id ELSE r.parent_id END
      WHERE r.kind='related' AND (r.parent_id=? OR r.child_id=?)
        AND other.deleted_at IS NULL AND other.kind<>'folder'
      ORDER BY other.title COLLATE NOCASE,other.id`).all(id,id,id) as unknown as MemoryTreeLink[];
    let root:MemoryTreeLink={id:current.id,title:current.title,kind:current.kind};
    const seenUp=new Set([current.id]);
    const focusPath=new Set([current.id]);
    for(let depth=0;depth<32;depth++){
      const parent=parentsOf(root.id)[0];
      if(!parent||seenUp.has(parent.id))break;
      seenUp.add(parent.id);root=parent;focusPath.add(parent.id);
    }
    const relatedIds=new Set(relatedRows.map(row=>row.id));
    const rows:MemoryTreeRowItem[]=[];
    const seenKeys=new Set<string>();
    const seenCards=new Set<string>();
    const walk=(card:MemoryTreeLink,path:string,depth:number,restricted:boolean)=>{
      const key=path+'/'+card.id;
      if(seenKeys.has(key)||seenCards.has(card.id))return;
      seenKeys.add(key);seenCards.add(card.id);
      rows.push({key,id:card.id,title:card.title,kind:card.kind,role:card.id===current.id?'current':'child',
        depth,arrow:relatedIds.has(card.id),relation:null});
      const next=card.id===current.id?false:restricted||(relatedIds.has(card.id)&&card.id!==current.id);
      for(const child of childrenOf(card.id)){
        if(next&&!focusPath.has(child.id))continue;
        walk(child,key,depth+1,next);
      }
    };
    walk(root,'',0,false);
    const present=new Set(rows.map(row=>row.id));
    const focusDepth=rows.find(row=>row.id===current.id)?.depth??0;
    for(const target of relatedRows){
      if(present.has(target.id))continue;
      rows.push({key:'related:'+target.id,id:target.id,title:target.title,kind:target.kind,role:'related',
        depth:focusDepth,arrow:true,
        relation:{parentId:[current.id,target.id].sort()[0],childId:[current.id,target.id].sort()[1],kind:'related'}});
    }
    const cards=rows.map(row=>({id:row.id,title:row.title,kind:row.kind,onPath:row.id===current.id,
      children:childrenOf(row.id).map(child=>child.id),memoryChildren:childrenOf(row.id).map(child=>child.id),
      related:row.id===current.id?relatedRows:[]}));
    return {roots:[root.id],cards,rows,
      prerequisites:(this.repository.query(`
        SELECT o.prerequisite_id AS id FROM card_dependency_overrides o
        WHERE o.mode='require' AND o.dependent_id=?
          AND EXISTS(SELECT 1 FROM nodes p WHERE p.id=o.prerequisite_id AND p.kind<>'folder' AND p.deleted_at IS NULL)
          AND EXISTS(SELECT 1 FROM nodes d WHERE d.id=o.dependent_id AND d.kind<>'folder' AND d.deleted_at IS NULL)
      `).all(id) as Array<{id:string}>).map(row=>String(row.id))};
  }

  createChild(id:string,title:string,kind?:MemoryTreeLink['kind']){
    const parent=this.repository.getNode(id);
    if(!parent||parent.kind==='folder'||!parent.folderId)throw Error(t('卡片或所属文件夹不存在。'));
    if(typeof title!=='string'||!title.trim())throw Error(t('名称不能为空。'));
    return this.repository.create({parentId:id,kind:kind??parent.kind,title},node=>{
      this.insert({parentId:id,childId:node.id,kind:'memory'});
    });
  }

  addMemoryChild(id:string,targetId:string,requirePrerequisite=false):boolean{
    if(typeof id!=='string'||typeof targetId!=='string'||id===targetId)throw Error(t('请选择另一张检测卡片。'));
    return this.repository.transaction(()=>{
      const parent=this.repository.getNode(id),child=this.repository.getNode(targetId);
      if(!parent||parent.kind==='folder'||!child||child.kind==='folder')throw Error(t('卡片不存在。'));

      const existing=this.repository.query("SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='memory'").get(id,targetId);
      const required=requirePrerequisite&&this.repository.query(
        "SELECT 1 FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=? AND mode='require'").get(targetId,id);
      if(existing&&(!requirePrerequisite||required))return false;
      if(this.memoryPathExists(targetId,id))throw Error(t('两张卡片不能互为子卡片，这会形成循环。'));
      if(requirePrerequisite){
        const loop=this.repository.query(`WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
          SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
        ), descendants(id) AS (
          VALUES (?) UNION SELECT edges.dependentId FROM edges JOIN descendants ON edges.prerequisiteId=descendants.id
        )
        SELECT EXISTS(SELECT 1 FROM descendants WHERE id=?) AS loop`).get(id,targetId);
        if(loop?.loop)throw Error(t('这条先修关系会形成循环。'));
      }
      const added=this.insert({parentId:id,childId:targetId,kind:'memory'});
      if(requirePrerequisite){
        this.repository.query(`INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,'require','manual')
          ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode='require',origin='manual'`).run(targetId,id);
        recordMemoryEvent(this.repository,{scope:'prerequisite',a:id,b:targetId,state:'on',payload:{mode:'require',origin:'manual'}});
      }
      return added||!!requirePrerequisite;
    });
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
      let changed=false;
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
      const key=(edge:MemoryEdge)=>JSON.stringify([edge.parentId,edge.childId]);
      const beforeKeys=new Set(before.map(key));
      let changed=false;
      for(const edge of after)
        if(!beforeKeys.has(key(edge)))changed=this.remove(edge.parentId,{...edge,kind:'memory'})||changed;
      for(const edge of before)changed=this.addMemoryChild(edge.parentId,edge.childId)||changed;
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
    return this.repository.query(`SELECT parent_id AS parentId,child_id AS childId FROM card_relations
      WHERE kind='memory' AND (parent_id IN (${marks}) OR child_id IN (${marks}))
      ORDER BY parent_id,child_id`).all(...list,...list) as unknown as MemoryEdge[];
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

      const memoryChanged=this.placeHighlightRelation(sourceId,targetId,relation);
      if(input.directed)return memoryChanged;
      saveRelatedHighlight(this.repository,sourceId,targetId,{...anchor,highlight:'related'});
      this.repository.query('UPDATE nodes SET anchor=NULL,updated_at=? WHERE id=?')
        .run(new Date().toISOString(),targetId);
      return true;
    });
  }

  private placeHighlightRelation(sourceId:string,targetId:string,relation:ConvertHighlightInput['relation']):boolean{
    const parents=(childId:string)=>this.repository.query(
      "SELECT parent_id AS id FROM card_relations WHERE child_id=? AND kind='memory' ORDER BY parent_id"
    ).all(childId).map(row=>String(row.id));
    const sourceParents=parents(sourceId),targetParents=parents(targetId);
    if(relation==='sibling'){
      if(sourceParents.some(id=>targetParents.includes(id))||(!sourceParents.length&&!targetParents.length))return false;
      const sourceParent=sourceParents.find(id=>id!==targetId);
      if(sourceParent)return this.moveMemoryChild(targetId,sourceParent).changed;
      if(sourceParents.includes(targetId)&&targetParents.length)return this.moveMemoryChild(sourceId,targetParents[0]).changed;
      let changed=false;
      const movedId=sourceParents.includes(targetId)?sourceId:targetId;
      for(const parentId of (movedId===sourceId?sourceParents:targetParents)){
        changed=this.deleteEdge({parentId,childId:movedId,kind:'memory'})||changed;
      }
      return changed;
    }
    const [parentId,childId]=relation==='parent'?[targetId,sourceId]:[sourceId,targetId];
    if((childId===sourceId?sourceParents:targetParents).includes(parentId))return false;
    this.deleteEdge({parentId:childId,childId:parentId,kind:'memory'});
    return this.moveMemoryChild(childId,parentId).changed;
  }

  addRelated(id:string,targetId:string):boolean{
    if(typeof id!=='string'||typeof targetId!=='string'||id===targetId)throw Error(t('请选择另一张卡片。'));
    return this.repository.transaction(()=>{
      const card=this.repository.getNode(id),target=this.repository.getNode(targetId);
      if(!card||card.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
      const [parentId,childId]=[id,targetId].sort();
      return this.insert({parentId,childId,kind:'related'});
    });
  }

  removeCurrent(id:string):{removed:RestorableRelation[];promoted:CardRelationKey[]}{
    return this.repository.transaction(()=>{
      const edges=this.repository.query(`SELECT parent_id AS parentId,child_id AS childId,kind,source_id AS sourceId,anchor
        FROM card_relations WHERE parent_id=? OR child_id=?`)
        .all(id,id) as unknown as Array<CardRelationKey&{sourceId:string|null;anchor:string|null}>;
      const removed:RestorableRelation[]=[];
      for(const {sourceId,anchor,...edge} of edges){
        const saved=sourceId?{...edge,sourceId,anchor:anchor?JSON.parse(anchor) as Anchor:null}:edge;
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
        const {parentId,childId,kind,sourceId,anchor}=edge;
        if(kind==='memory'){
          changed=this.addMemoryChild(parentId,childId)||changed;
        }else if(sourceId){
          const targetId=sourceId===parentId?childId:parentId;
          const source=this.repository.getNode(sourceId),target=this.repository.getNode(targetId);
          if(!source||source.kind==='folder'||!target||target.kind==='folder')throw Error(t('卡片不存在。'));
          const [a,b]=[parentId,childId].sort();
          if(!this.repository.query("SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'").get(a,b)){
            saveRelatedHighlight(this.repository,sourceId,targetId,anchor??null);
            changed=true;
          }
        }else{
          changed=this.addRelated(parentId,childId)||changed;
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
      const inside=new Set(subtree);
      const edges=this.repository.query('SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations').all() as unknown as CardRelationKey[];
      return edges.filter(edge=>inside.has(edge.parentId)||inside.has(edge.childId)).filter(edge=>this.deleteEdge(edge)).length;
    });
  }

  private deleteEdge({parentId,childId,kind}:CardRelationKey):boolean{
    const [a,b]=kind==='related'?[parentId,childId].sort():[parentId,childId];
    const changes=Number(this.repository.query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?')
      .run(a,b,kind).changes);
    if(changes)recordMemoryEvent(this.repository,{scope:'relation',a,b,state:'off',payload:{kind}});
    return changes>0;
  }

  remove(id:string,{parentId,childId,kind}:CardRelationKey):boolean{
    if((id!==parentId&&id!==childId)||!['memory','related'].includes(kind))throw Error(t('无效的卡片关系。'));
    if(kind==='related'&&parentId>childId)[parentId,childId]=[childId,parentId];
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
