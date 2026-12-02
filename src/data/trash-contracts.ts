import {t} from '../core/i18n';
import {TRASH_RETENTION_RANGE} from '../core/settings';
import type {Repository} from './database';

type CardId={id:string};

export interface TrashActions{
  remove:{input:CardId&{mode?:Parameters<Repository['remove']>[1]};output:ReturnType<Repository['remove']>};
  undoCreation:{input:CardId;output:ReturnType<Repository['undoCreation']>};
  trashRestore:{input:CardId;output:ReturnType<Repository['trashRestore']>};
  trashPurge:{input:CardId;output:true};
  trashCleanup:{input:{retentionDays?:number}|undefined;output:ReturnType<Repository['trashCleanup']>};
}

export type TrashRequest=<K extends keyof TrashActions>(
  action:K,...args:undefined extends TrashActions[K]['input']?[payload?:TrashActions[K]['input']]:[payload:TrashActions[K]['input']]
)=>Promise<TrashActions[K]['output']>;

function invalidTrashRequest():never{throw Error(t('无效请求。'));}

function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalidTrashRequest();
  return value as Record<string,unknown>;
}

export function readTrashId(input:unknown):string{
  const {id}=record(input);
  if(typeof id!=='string'||!id.trim())invalidTrashRequest();
  return id;
}

export function readRemoval(input:unknown):TrashActions['remove']['input']{
  const value=record(input),{mode}=value;
  if(Object.keys(value).some(key=>key!=='id'&&key!=='mode')||
    mode!==undefined&&mode!=='single'&&mode!=='branch')invalidTrashRequest();
  return {id:readTrashId(value),mode};
}

export function readRetentionDays(input:unknown):number|undefined{
  if(input===undefined)return undefined;
  const value=record(input);
  if(Object.keys(value).some(key=>key!=='retentionDays'))invalidTrashRequest();
  const {retentionDays}=value;
  const [min,max]=TRASH_RETENTION_RANGE;
  if(retentionDays!==undefined&&(typeof retentionDays!=='number'||!Number.isInteger(retentionDays)||
    retentionDays<min||retentionDays>max))invalidTrashRequest();
  return retentionDays;
}
