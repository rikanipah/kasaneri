import { t } from '../core/i18n';
import type {CatalogPage,CatalogQuery,CatalogStatus,NodeKind} from '../core/model';
import {Repository} from '../data/database';
import {countRows,listRows,type CatalogSort} from './query';
import {buildWhere,from,SORT_KEYS,STATUS_VALUES} from './where';

export class CardCatalog {
  constructor(private repository:Repository,private now:()=>number=Date.now){
    if(!repository.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_substrings'").get())repository.transaction(()=>{
      repository.db.exec(`CREATE VIRTUAL TABLE nodes_substrings USING fts5(title,content,answer,id,content='nodes',content_rowid='rowid',tokenize='trigram',detail=none);
        CREATE TRIGGER nodes_substrings_insert AFTER INSERT ON nodes BEGIN
          INSERT INTO nodes_substrings(rowid,title,content,answer,id) VALUES(new.rowid,new.title,new.content,new.answer,new.id);END;
        CREATE TRIGGER nodes_substrings_update AFTER UPDATE OF title,content,answer ON nodes BEGIN
          INSERT INTO nodes_substrings(nodes_substrings,rowid,title,content,answer,id) VALUES('delete',old.rowid,old.title,old.content,old.answer,old.id);
          INSERT INTO nodes_substrings(rowid,title,content,answer,id) VALUES(new.rowid,new.title,new.content,new.answer,new.id);END;
        CREATE TRIGGER nodes_substrings_delete AFTER DELETE ON nodes BEGIN
          INSERT INTO nodes_substrings(nodes_substrings,rowid,title,content,answer,id) VALUES('delete',old.rowid,old.title,old.content,old.answer,old.id);END;
        INSERT INTO nodes_substrings(nodes_substrings) VALUES('rebuild');`);
    });
  }
  private dayStartNow():number{
    let hour=4;
    try{
      const stored=this.repository.getSetting('studySettings') as Record<string,unknown>|null;
      const value=Number(stored?.dayStartHour);
      if(Number.isFinite(value)&&value>=0&&value<=23)hour=Math.round(value);
    }catch{}
    const at=this.now(),date=new Date(at);
    date.setHours(hour,0,0,0);
    if(date.getTime()>at)date.setDate(date.getDate()-1);
    return date.getTime();
  }
  private selection(input:CatalogQuery){
    const query=String(input.query||'').trim();if(query.length>200)throw Error(t('搜索内容请控制在 200 字以内。'));
    const sort=(input.sort||'created') as CatalogSort,direction=input.direction||'desc';
    const kinds=[...new Set<NodeKind>([
      ...(Array.isArray(input.kinds)?input.kinds:[]),
      ...(input.kind&&input.kind!=='all'?[input.kind]:[]),
    ])];
    const statuses=[...new Set<CatalogStatus>([
      ...(Array.isArray(input.statuses)?input.statuses:[]),
      ...(input.status&&input.status!=='all'?[input.status]:[]),
    ])];
    if(kinds.some(kind=>!['topic','material','cloze'].includes(kind))||
        statuses.some(status=>!STATUS_VALUES.includes(status)))throw Error(t('筛选条件无效。'));
    if(!SORT_KEYS.includes(sort)||!['asc','desc'].includes(direction))throw Error(t('排序方式无效。'));
    const limit=Math.max(1,Math.min(10000,Math.floor(Number(input.limit)||100))),offset=Math.max(0,Math.floor(Number(input.offset)||0));
    if(!Number.isSafeInteger(offset))throw Error(t('页码无效。'));
    const conflictIds=Array.isArray(input.conflictIds)?input.conflictIds.filter(id=>typeof id==='string'):[];
    let {where,args}=buildWhere({now:()=>this.now(),dayStartNow:()=>this.dayStartNow()},
      {query,kinds,statuses,folderId:input.folderId,conflictIds});
    if(input.nodeIds!==undefined){
      if(!Array.isArray(input.nodeIds)||input.nodeIds.length>10000||input.nodeIds.some(id=>typeof id!=='string'))throw Error(t('筛选条件无效。'));
      where+=' AND n.id IN(SELECT value FROM json_each(?))';args.push(JSON.stringify(input.nodeIds));
    }
    if(input.pick){
      const {sourceId,kind,scope}=input.pick;
      if(typeof sourceId!=='string'||!['related','memory'].includes(kind)||!['all','parent','child','sibling'].includes(scope))throw Error(t('筛选条件无效。'));
      const source=this.repository.getNode(sourceId);
      where+=" AND n.deleted_at IS NULL AND n.kind!='folder' AND n.id<>?";args.push(sourceId);
      if(!source)where+=' AND 0';
      else if(scope==='parent'){where+=' AND n.id=?';args.push(source.parentId??'');}
      else if(scope==='child'){where+=' AND n.parent_id=?';args.push(source.id);}
      else if(scope==='sibling'){
        if(source.parentId){where+=' AND n.parent_id=?';args.push(source.parentId);}
        else where+=' AND n.parent_id IS NULL';
      }

    }
    return {where,args,sort,direction,limit,offset};
  }
  list(input:CatalogQuery={}):CatalogPage {
    const {where,args,sort,direction,limit,offset}=this.selection(input);
    const total=input.countTotal===false?-1:countRows(this.repository,{where,args});
    const items=listRows(this.repository,{where,args,sort,direction:direction as 'asc'|'desc',limit,offset});
    return {items,total,offset,limit};
  }

  tree(input:CatalogQuery={}):import('../core/model').CatalogTreeBranch[]{
    const {where,args}=this.selection(input);
    const rows=this.repository.query(`WITH RECURSIVE hits(id) AS (
      SELECT n.id ${from} ${where} AND n.kind!='folder'
    ), lineage(id) AS (
      SELECT id FROM hits
      UNION SELECT n.parent_id FROM nodes n JOIN lineage l ON l.id=n.id WHERE n.parent_id IS NOT NULL
    )
    SELECT n.id,n.parent_id AS parentId,n.folder_id AS folderId,n.priority,n.source_id AS sourceId,n.kind,n.title,n.position,
      n.deleted_at AS deletedAt,n.study_ready AS reviewReady,COALESCE(rc.enabled,0) AS reviewEnabled,
      COALESCE(rs.enabled,0) AS pushEnabled,EXISTS(SELECT 1 FROM hits WHERE hits.id=n.id) AS matched
    FROM lineage l JOIN nodes n ON n.id=l.id
      LEFT JOIN review_cards rc ON rc.node_id=n.id LEFT JOIN reading_state rs ON rs.node_id=n.id
    ORDER BY n.position,n.id`).all(...args) as unknown as Array<import('../core/model').CatalogTreeNode&{matched:number}>;
    const all=new Map(rows.map(row=>[row.id,row])),groups=new Map<string|null,import('../core/model').CatalogTreeNode[]>();
    const matched=new Set(rows.filter(row=>row.matched).map(row=>row.id));
    for(const row of rows){
      if(!row.matched)continue;
      let parent=row.parentId;
      const seen=new Set([row.id]);
      while(parent&&!matched.has(parent)){
        if(seen.has(parent))throw Error(t('目录包含循环关系。'));
        seen.add(parent);parent=all.get(parent)?.parentId??null;
      }
      if(parent===row.id)throw Error(t('目录包含循环关系。'));
      const {matched:_,...node}=row;
      node.hasChildren=false;
      let branch=groups.get(parent);
      if(!branch)groups.set(parent,branch=[]);
      branch.push(node);
    }
    for(const nodes of groups.values())for(const node of nodes)node.hasChildren=groups.has(node.id);
    return [...groups].map(([parentId,items])=>({parentId,items}));
  }
}
