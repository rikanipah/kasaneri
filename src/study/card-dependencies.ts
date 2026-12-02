import { t } from '../core/i18n';
import type {Repository} from '../data/database';
import type {DependencyOverride} from '../core/model';
import {recordMemoryEvent} from '../sync/memory-ops';
import {scheduledIntervalDays} from './quota';

interface Rule {prerequisiteId:string;dependentId:string;mode:DependencyOverride}

interface MasteryRow {
  kind: string;
  readingEnabled: number | null;
  readingInterval: number | null;
  readingReps: number | null;
  reviewEnabled: number | null;
  reviewState: string | null;
  dueAt: number | null;
  stage: number | null;
}

function isMasteredRow(row:MasteryRow|undefined,limits:{reviewDays:number;readingDays:number;dayStartHour:number}):boolean{
  if(!row||row.kind==='folder')return false;
  const readingPass=row.readingEnabled!==null&&Number(row.readingReps)>0
    &&Number(row.readingInterval)>=limits.readingDays*86400000;
  if(row.kind!=='cloze')return readingPass;
  if(row.reviewEnabled===null||row.reviewState===null)return false;
  let state:any;
  try{state=JSON.parse(String(row.reviewState));}catch{return false;}
  const last=Date.parse(state?.lastReviewAt??'');
  if(!Number.isFinite(last)||Number(row.stage)!==2)return false;
  const interval=scheduledIntervalDays(state,Number(row.dueAt),limits.dayStartHour);
  const memoryPass=Number.isFinite(interval)&&interval>=limits.reviewDays;
  const inReading=Number(row.readingEnabled)===1&&Number(row.reviewEnabled)===0;
  return memoryPass&&(!inReading||readingPass);
}

const liveCard=(alias:string)=>`EXISTS(SELECT 1 FROM nodes ${alias} WHERE ${alias}.id=o.${alias==='p'?'prerequisite_id':'dependent_id'}
  AND ${alias}.kind<>'folder' AND ${alias}.deleted_at IS NULL)`;

export class CardDependencies {
  private readonly thresholds:(id:string)=>{reviewDays:number;readingDays:number;dayStartHour:number};
  constructor(private readonly repository:Repository,thresholds?:(id:string)=>{reviewDays:number;readingDays:number;dayStartHour:number}){
    this.thresholds=thresholds??(()=>{
      const settings=repository.getSetting('studySettings') as any;
      return {reviewDays:settings?.prerequisiteReviewDays??4,readingDays:settings?.prerequisiteReadingDays??4,dayStartHour:settings?.dayStartHour??4};
    });
  }

  prerequisites(id:string):string[]{
    return this.repository.query(`
      SELECT o.prerequisite_id AS prerequisiteId
      FROM card_dependency_overrides o
      WHERE o.mode='require' AND o.dependent_id=? AND ${liveCard('p')} AND ${liveCard('d')}
    `).all(id).map(row=>String(row.prerequisiteId));
  }

  list(id:string){
    const rows=this.repository.query(`
      SELECT o.prerequisite_id AS prerequisiteId,o.dependent_id AS dependentId,o.mode,prerequisite.title
      FROM card_dependency_overrides o
      JOIN nodes prerequisite ON prerequisite.id=o.prerequisite_id
      WHERE o.mode='require' AND o.dependent_id=? AND ${liveCard('p')} AND ${liveCard('d')}
      ORDER BY prerequisite.title COLLATE NOCASE,o.prerequisite_id
    `).all(id) as unknown as Array<Rule&{title:string}>;
    return rows.map(({prerequisiteId,title,mode})=>{
      const rating=this.effectiveRating(prerequisiteId);
      return {id:prerequisiteId,title,mode,mastered:this.mastered(prerequisiteId),rating};
    });
  }

  setOverride(dependentId:string,prerequisiteId:string,mode:DependencyOverride,expected?:DependencyOverride):void{
    if(typeof dependentId!=='string'||typeof prerequisiteId!=='string'||dependentId===prerequisiteId)
      throw Error(t('请选择另一张检测卡片。'));
    if(mode!==null&&mode!=='require'&&mode!=='ignore')throw Error(t('先修设置无效。'));
    this.repository.transaction(()=>{
      const endpoints=this.repository.query("SELECT count(*) AS n FROM nodes WHERE id IN (?,?) AND kind<>'folder' AND deleted_at IS NULL")
        .get(dependentId,prerequisiteId);
      if(endpoints?.n!==2)throw Error(t('卡片不存在。'));
      if(expected!==undefined){
        const rule=this.repository.query('SELECT mode FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
          .get(prerequisiteId,dependentId);
        if((rule?.mode??null)!==expected)throw Error(t('先修设置已变化，请重新打开卡片信息。'));
      }
      if(mode===null){
        const changes=Number(this.repository.query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
          .run(prerequisiteId,dependentId).changes);
        if(changes)recordMemoryEvent(this.repository,{scope:'prerequisite',a:dependentId,b:prerequisiteId,state:'off',payload:{}});
      }else{
        this.repository.query(`
          INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,?,'manual')
          ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin='manual'
        `).run(prerequisiteId,dependentId,mode);
        recordMemoryEvent(this.repository,{scope:'prerequisite',a:dependentId,b:prerequisiteId,state:'on',payload:{mode,origin:'manual'}});
      }
      if(mode!=='ignore'&&this.formsCycle(prerequisiteId,dependentId))throw Error(t('这条先修关系会形成循环。'));
    });
  }

  private formsCycle(prerequisiteId:string,dependentId:string):boolean{
    return !!this.repository.query(`
      WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
        SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
      ), descendants(id) AS (
        SELECT dependentId FROM edges WHERE prerequisiteId=? AND dependentId=?
        UNION
        SELECT e.dependentId FROM edges e JOIN descendants d ON d.id=e.prerequisiteId
      )
      SELECT 1 FROM descendants WHERE id=? LIMIT 1
    `).get(prerequisiteId,dependentId,prerequisiteId);
  }

  blocked():Set<string>{
    const edges=this.repository.query(`
      SELECT o.prerequisite_id AS prerequisiteId,o.dependent_id AS dependentId
      FROM card_dependency_overrides o
      WHERE o.mode='require' AND ${liveCard('p')} AND ${liveCard('d')}
    `).all() as unknown as Array<Pick<Rule,'prerequisiteId'|'dependentId'>>;
    const downstream=new Map<string,string[]>();
    for(const edge of edges){
      const children=downstream.get(edge.prerequisiteId)??[];
      children.push(edge.dependentId);downstream.set(edge.prerequisiteId,children);
    }
    const parents=this.masteryRows([...downstream.keys()]);
    const blocked=new Set<string>();
    for(const [id,children] of downstream){
      if(!isMasteredRow(parents.get(id),this.thresholds(id)))for(const child of children)blocked.add(child);
    }
    for(const id of blocked)for(const child of downstream.get(id)??[])blocked.add(child);
    return blocked;
  }

  private masteryRows(ids:readonly string[]):Map<string,MasteryRow>{
    const rows=new Map<string,MasteryRow>();
    const unique=[...new Set(ids)];
    if(!unique.length)return rows;
    const found=this.repository.query(`
      SELECT n.id AS id,n.kind AS kind,
        rs.enabled AS readingEnabled,rs.interval_ms AS readingInterval,rs.reps AS readingReps,
        rc.enabled AS reviewEnabled,rc.state AS reviewState,rc.due_at AS dueAt,rc.stage AS stage
      FROM nodes n
      LEFT JOIN reading_state rs ON rs.node_id=n.id
      LEFT JOIN review_cards rc ON rc.node_id=n.id
      WHERE n.deleted_at IS NULL AND n.id IN(SELECT value FROM json_each(?))
    `).all(JSON.stringify(unique)) as unknown as Array<MasteryRow&{id:string}>;
    for(const row of found)rows.set(String(row.id),row);
    return rows;
  }

  private mastered(id:string):boolean{
    return isMasteredRow(this.masteryRows([id]).get(id),this.thresholds(id));
  }

  private effective(id:string):{rating:number;at:number}|null{
    const card=this.repository.query('SELECT state FROM review_cards WHERE node_id=?').get(id);
    if(typeof card?.state!=='string')return null;
    const active=this.repository.query(`
      SELECT rating,reviewed_at FROM review_log WHERE node_id=? AND undone_at IS NULL AND after_state=?
      ORDER BY reviewed_at DESC,event_id DESC LIMIT 1
    `).get(id,card.state) as {rating:number;reviewed_at:number}|undefined;
    if(active)return {rating:Number(active.rating),at:Number(active.reviewed_at)};

    const last=Date.parse(JSON.parse(card.state)?.lastReviewAt??'');
    if(!Number.isFinite(last))return null;
    const second=Math.floor(last/1000)*1000;
    const imported=this.repository.query(`
      SELECT rating,reviewed_at FROM review_log WHERE node_id=? AND undone_at IS NULL AND algorithm_version='anki:historical'
        AND reviewed_at>=? AND reviewed_at<? AND json_extract(details,'$.anki.type') IS NOT 4
      ORDER BY reviewed_at DESC,event_id DESC LIMIT 1
    `).get(id,second,second+1000) as {rating:number;reviewed_at:number}|undefined;
    return imported?{rating:Number(imported.rating),at:Number(imported.reviewed_at)}:null;
  }

  private effectiveRating(id:string):number|null{return this.effective(id)?.rating??null;}
}
