import {t} from '../core/i18n';
import {parseCardSearch,prefixClauses,escapeLikeText} from '../core/search-filter';
import type {CatalogStatus,NodeKind} from '../core/model';
import {parseSearch} from './search-syntax';

export const enabled=`CASE WHEN n.kind='cloze' THEN COALESCE(r.enabled,1) ELSE COALESCE(s.enabled,1) END`;
export const stage=`CASE WHEN n.kind='cloze' THEN COALESCE(r.stage,0) WHEN COALESCE(s.reps,0)=0 THEN 0 ELSE 2 END`;
export const due=`CASE WHEN n.kind='cloze' THEN r.due_at ELSE s.due_at END`;
export const stateExpr=`CASE WHEN n.study_ready=0 THEN 'empty'
  WHEN EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') THEN 'hold'
  WHEN s.enabled=1 AND(n.kind!='cloze' OR COALESCE(r.enabled,0)=0) THEN 'push'
  WHEN ${enabled}=1 AND EXISTS(SELECT 1 FROM node_tags bt WHERE bt.node_id=n.id AND bt.tag='buried') AND COALESCE(r.due_at,0)>CAST(strftime('%s','now') AS INTEGER)*1000 THEN 'buried'
  WHEN (${enabled})=0 THEN 'suspended'
  WHEN (${stage})=0 THEN 'new' WHEN (${stage}) IN(1,3) THEN 'learning' ELSE 'review' END`;
export const from=`FROM nodes n LEFT JOIN nodes f ON f.id=n.folder_id
 LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id`;

export const STATUS_VALUES:CatalogStatus[]=['new','learning','review','hold','buried','due','suspended','empty','push','leech','conflict'];
export const SORT_KEYS=['created','updated','title','due','kind','folder','state','reps'];

export interface WhereContext{
  now():number;
  dayStartNow():number;
}
export interface WhereInput{
  query:string;
  kinds:NodeKind[];
  statuses:CatalogStatus[];
  folderId?:string|null;
  conflictIds:string[];
}
export function buildWhere(context:WhereContext,input:WhereInput):{where:string;args:any[]}{
  const conditions:string[]=[],args:any[]=[];
  const escapeLike=(value:string)=>'%'+escapeLikeText(value)+'%';
  const statusCondition=(status:CatalogStatus):string=>{
    if(status==='conflict'){
      args.push(JSON.stringify(input.conflictIds));
      return 'n.id IN (SELECT value FROM json_each(?))';
    }
    const parts=["n.deleted_at IS NULL","n.kind!='folder'"];
    if(status==='suspended')parts.push(`(${enabled})=0`);
      else if(status==='push')parts.push("s.enabled=1 AND(n.kind!='cloze' OR r.enabled=0)");
    else if(status==='hold')parts.push("n.id IN(SELECT node_id FROM node_tags WHERE tag='hold')");
    else if(status==='buried')parts.push("EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='buried')");
    else if(status==='leech')parts.push("EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='leech')");
    else if(status==='empty')parts.push('n.study_ready=0');
    else{
      parts.push(`n.kind='cloze' AND n.study_ready=1 AND r.enabled=1`);
      if(status==='due'){parts.push(`(${due})<=?`);args.push(context.now());}
      else parts.push(`(${stage}) ${status==='new'?'=0':status==='learning'?'IN(1,3)':'=2'}`);
    }
    return '('+parts.join(' AND ')+')';
  };
  if(input.statuses.length)conditions.push('('+input.statuses.map(statusCondition).join(' OR ')+')');
  else conditions.push('n.deleted_at IS NULL',"n.kind!='folder'");
  if(input.kinds.length){conditions.push(`n.kind IN (${input.kinds.map(()=>'?').join(',')})`);args.push(...input.kinds);}
  const prefix=parseCardSearch(input.query);
  const prefixFilters=prefixClauses(prefix,'n');
  conditions.push(...prefixFilters.clauses);
  args.push(...prefixFilters.args);
  if(input.folderId){conditions.push(`n.folder_id IN(WITH RECURSIVE decks(id) AS(SELECT id FROM nodes WHERE id=? AND kind='folder' AND deleted_at IS NULL
    UNION ALL SELECT c.id FROM nodes c JOIN decks p ON c.parent_id=p.id WHERE c.kind='folder' AND c.deleted_at IS NULL) SELECT id FROM decks)`);args.push(String(input.folderId));}
  const parsed=parseSearch(prefix.text);
  const freeText:string[]=[];
  for(const term of parsed.terms){
    if(term.value==='__OR__')continue;
    if(term.field===''){freeText.push(term.value);continue;}
    const not=term.negated?'NOT ':'';
    if(term.field==='deck'){
      conditions.push(`${not}n.folder_id IN(WITH RECURSIVE d(id) AS(SELECT id FROM nodes WHERE kind='folder' AND deleted_at IS NULL AND title LIKE ? ESCAPE '\\'
        UNION ALL SELECT c.id FROM nodes c JOIN d p ON c.parent_id=p.id WHERE c.kind='folder' AND c.deleted_at IS NULL) SELECT id FROM d)`);
      args.push(escapeLike(term.value));
    }else if(term.field==='tag'){
      conditions.push(`${not}EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag LIKE ? ESCAPE '\\')`);
      args.push(escapeLike(term.value));
    }else if(term.field==='is'){
      const map:Record<string,string>={
        new:"n.kind='cloze' AND r.stage=0",
        learning:"n.kind='cloze' AND r.stage IN(1,3)",
        review:"n.kind='cloze' AND r.stage=2",
        suspended:"n.kind='cloze' AND r.enabled=0",
        buried:'COALESCE(r.buried_until,0)>'+String(context.now()),
        due:"n.kind='cloze' AND r.due_at<="+String(context.now()),
      };
      conditions.push(`${not}(${map[term.value]??'1=0'})`);
    }else if(term.field==='prop'&&term.key){
      const column:Record<string,string>={ivl:"COALESCE(json_extract(r.state,'$.scheduledDays'),0)",reps:"COALESCE(json_extract(r.state,'$.reps'),0)",lapses:"COALESCE(json_extract(r.state,'$.lapses'),0)",ease:"COALESCE(json_extract(r.state,'$.difficulty'),0)",due:'r.due_at'};
      const expr=column[term.key];
      if(expr){conditions.push(`${not}(${expr} ${term.op??'='} ?)`);args.push(Number(term.value));}
    }else if(term.field==='rated'){
      const [daysText,ratingText]=term.value.split(':');
      const days=Math.max(1,Math.floor(Number(daysText)||1));
      const rating=ratingText?Number(ratingText):null;
      conditions.push(`${not}EXISTS(SELECT 1 FROM review_log rl WHERE rl.node_id=n.id AND rl.undone_at IS NULL AND rl.reviewed_at>=?${rating?' AND rl.rating=?':''})`);
      args.push(context.dayStartNow()-(days-1)*86400000);
      if(rating)args.push(rating);
    }else if(term.field==='added'||term.field==='edited'){
      const days=Math.max(1,Math.floor(Number(term.value)||1));
      const column=term.field==='added'?'n.created_at':'n.updated_at';
      conditions.push(`${not}${column}>=?`);
      args.push(context.dayStartNow()-(days-1)*86400000);
    }
  }
  for(const term of freeText){
    const characters=Array.from(term);
    if(characters.length>=3){
      const grams=new Set(Array.from({length:characters.length-2},(_,index)=>characters.slice(index,index+3).join('')));
      conditions.push('n.rowid IN(SELECT rowid FROM nodes_substrings WHERE nodes_substrings MATCH ?)');
      args.push([...grams].map(gram=>'"'+gram.replaceAll('"','""')+'"').join(' AND '));
    }
    conditions.push("(n.title LIKE ? ESCAPE '\\' OR n.content LIKE ? ESCAPE '\\' OR n.answer LIKE ? ESCAPE '\\' OR n.id LIKE ? ESCAPE '\\' OR EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag LIKE ? ESCAPE '\\'))");
    const value=escapeLike(term);args.push(value,value,value,value,value);
  }
  if(!conditions.length)throw Error(t('筛选条件无效。'));
  return {where:'WHERE '+conditions.join(' AND '),args};
}
