import { t } from '../core/i18n';
import type {CatalogPage,CatalogQuery,CatalogStatus,NodeKind} from '../core/model';
import {Repository} from '../data/database';
import {countRows,listRows,type CatalogSort} from './query';
import {buildWhere,SORT_KEYS,STATUS_VALUES} from './where';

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
  list(input:CatalogQuery={}):CatalogPage {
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
    const {where,args}=buildWhere({now:()=>this.now(),dayStartNow:()=>this.dayStartNow()},
      {query,kinds,statuses,folderId:input.folderId,conflictIds});
    const total=input.countTotal===false?-1:countRows(this.repository,{where,args});
    const items=listRows(this.repository,{where,args,sort,direction:direction as 'asc'|'desc',limit,offset});
    return {items,total,offset,limit};
  }
}
