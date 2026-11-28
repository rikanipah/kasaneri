import {DefaultScheduler,Rating} from 'ts-fsrs';
import type {Material} from '../core/model';
import type {Repository} from '../data/database';
import type {DeckProfiles} from '../folders/decks';
import {profileKey} from '../folders/decks';
import type {StudySettings} from '../core/settings';
import {readSchedule} from '../sync/study-changes';
import {minimumReviewFuzzInterval} from './fuzz';
import {dayStartMs} from './quota';

type Row=Record<string,any>;
type Scheduler=Awaited<ReturnType<typeof DefaultScheduler>>;

export interface GradeContext{
  repository:Repository;
  settings:StudySettings;
  profiles:DeckProfiles;
  card(row:Row):any;
  schedulerForDeck(folderId:string|null):Scheduler;
  reviewIntervalDays(node:Material,dueAt:number,raw:number,minimum:number,maximum:number,now:number,reps:number):number;
  loadBalanceAdjust(presetKey:string,stage:unknown,enabled:unknown,dueAt:unknown,delta:number):void;
}

export interface FsrsGradeInput{
  node:Material;
  before:Row;
  rating:1|2|3|4;
  now:number;
  eventId:string;
  details:Record<string,unknown>;
}

export function stepTextToMs(step:string|undefined):number{
  const match=String(step??'').match(/^([\d.]+)\s*([smhd])$/i);
  if(!match)return 0;
  const value=Number(match[1]);
  if(!Number.isFinite(value))return 0;
  const unit=match[2].toLowerCase() as 's'|'m'|'h'|'d';
  return value*({s:1000,m:60000,h:3600000,d:86400000}[unit]??0);
}

export function applyFsrsGrade(context:GradeContext,input:FsrsGradeInput):void{
  const {node,before,rating,now,eventId,details}=input;
  const {repository,settings,profiles}=context;
  const profile=profiles.resolve(node.folderId);
  const card=context.card(before),lapsesBefore=card.lapses;
  const result=context.schedulerForDeck(node.folderId).review({card,grade:rating,now:new Date(now)});
  let dueAt=result.card.dueAt.getTime();
  const stateBefore=Number(card.state),stepBefore=Number((card as any).learningStep??before.learning_step??0);
  const learningResult=result.card.state===1||result.card.state===3;
  if(learningResult){
    if(rating===2&&(stateBefore===1||stateBefore===3)&&stepBefore>0){
      const steps=(stateBefore===3?profile.relearningSteps:profile.learningSteps)||[];
      const current=steps[Math.min(stepBefore,steps.length-1)];
      const ms=stepTextToMs(current);
      if(ms>0)dueAt=now+ms;
    }
  }
  if((result.card.state===1||result.card.state===3)&&settings.learningStepFuzz!==false){
    const base=dueAt-now;
    if(base>0){
      const seed=String(node.id)+String((result.card as any).reps??0);
      let hash=2166136261;
      for(let i=0;i<seed.length;i++){hash^=seed.charCodeAt(i);hash=Math.imul(hash,16777619)>>>0;}
      dueAt=now+base+Math.floor((hash/4294967296)*Math.min(base*0.25,300000));
    }
  }
  if(result.card.state===2){
    const scheduled=Number((result.card as any).scheduled_days);
    const raw=Number.isFinite(scheduled)&&scheduled>0?scheduled:Math.round((dueAt-now)/86400000);
    const maximum=Math.max(1,Math.round(Number(settings.maximumInterval)||36500));
    const previous=Math.max(1,Math.round(Number((card as any).scheduledDays??raw)));
    const minimum=Math.max(1,Math.min(maximum,minimumReviewFuzzInterval(raw,previous,maximum)));
    const ideal=Math.min(maximum,Math.max(minimum,Math.round(raw)));
    const days=context.reviewIntervalDays(node,dueAt,raw,minimum,maximum,now,Number((result.card as any).reps??0));
    if(days!==ideal)dueAt=dueAt+(days-ideal)*86400000;
  }
  const dayLearning=((result.card.state===1||result.card.state===3)&&dueAt>=dayStartMs(now,settings.dayStartHour)+86400000)?1:0;
  if(result.card.state===2||dayLearning===1)dueAt=dayStartMs(dueAt,settings.dayStartHour);
  if(result.card.dueAt.getTime()!==dueAt)(result.card as any).dueAt=new Date(dueAt);
  const version='ts-fsrs/6.0.0:'+(profile.fsrsVersion||'FSRS-6'),state=JSON.stringify(result.card);
  const learningStep=Math.max(0,Math.floor(Number((result.card as any).learningStep??0)))||0;
  context.loadBalanceAdjust(profileKey(profile),before.stage,before.enabled,before.due_at,-1);
  repository.query('UPDATE review_cards SET state=?,due_at=?,stage=?,day_learning=?,learning_step=?,revision=revision+1,algorithm_version=?,updated_at=? WHERE node_id=?')
    .run(state,dueAt,result.card.state,dayLearning,learningStep,version,now,node.id);
  const lapses=result.card.lapses,threshold=profile.leechThreshold;
  let leechEffect,reviewEnabled=1;
  if(rating===Rating.Again&&lapses>lapsesBefore&&threshold>0&&lapses>=threshold&&(lapses-threshold)%Math.ceil(threshold/2)===0){
    const previous=readSchedule(repository,node.id)!;
    repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'leech')").run(node.id);
    if(profile.leechAction==='suspend'){
      reviewEnabled=0;
      repository.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(node.id);
      repository.query('UPDATE reading_state SET enabled=1,due_at=MIN(due_at,?),revision=revision+1 WHERE node_id=?').run(now,node.id);
    }
    const after=readSchedule(repository,node.id)!;
    leechEffect={previous:{tag:previous.leech,reviewEnabled:previous.review!.enabled,pushEnabled:previous.reading.enabled,pushDueAt:previous.reading.due_at},
      after:{tag:after.leech,reviewEnabled:after.review!.enabled,pushEnabled:after.reading.enabled,pushDueAt:after.reading.due_at}};
  }
  context.loadBalanceAdjust(profileKey(profile),result.card.state,reviewEnabled,dueAt,1);
  repository.query('INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,?,?,?,?)')
    .run(eventId,node.id,now,rating,version,before.state,state,JSON.stringify({revlog:result.revlog,settings:profile,deckId:node.folderId,...details,leechEffect}));
}
