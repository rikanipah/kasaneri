import type {Repository} from '../data/database';
import type {StudySettings} from '../core/settings';
import {resolveInheritedPushQueuePriority} from '../vendor/foliole/unifiedPushQueueRules';

type Row=Record<string,any>;

export interface PushContext{
  repository:Repository;
  settings:StudySettings;
}

export const GROWTH_MIN=1.1;
export const GROWTH_MAX=1.5;

export function pushPriority(context:PushContext,id:string):number{
  return resolveInheritedPushQueuePriority(context.repository.path(id).reverse().map(node=>node.priority),
    context.settings.defaultPriority as any);
}

export function readingGrowth(context:PushContext,id:string):number{
  const priority=pushPriority(context,id)||context.settings.defaultPriority;
  return Math.round((GROWTH_MIN+(priority-1)*(GROWTH_MAX-GROWTH_MIN)/8)*100)/100;
}

export function pushSchedule(context:PushContext,id:string,row:Row,action:'read'|'later',now:number){
  const settings=context.settings;
  if(action==='later'&&settings.readingLaterDays>0){
    return {dueAt:now+settings.readingLaterDays*86400000,interval:Number(row.interval_ms),reps:Number(row.reps)};
  }
  const initial=settings.readingInitialDays*86400000;
  const reps=Number(row.reps);
  const interval=Math.round(reps<=0?initial:Math.max(initial,Number(row.interval_ms)*Math.pow(readingGrowth(context,id),action==='later'?0.5:1)));
  return {dueAt:now+interval,interval,reps:reps+1};
}
