import {t} from '../core/i18n';
import type {Repository} from './database';

interface AssetTrashActions{
  assetUsage:{input:{limit?:number}|undefined;output:ReturnType<Repository['assetUsage']>&{dir:string}};
  assetTrashList:{input:undefined;output:ReturnType<Repository['trashedAssets']>};
  assetTrashUnused:{input:undefined;output:ReturnType<Repository['trashUnusedAssets']>};
  assetRestore:{input:{id:string};output:boolean};
  assetPurge:{input:{id:string};output:boolean};
}
export type AssetTrashRequest=<K extends keyof AssetTrashActions>(action:K,
  ...args:undefined extends AssetTrashActions[K]['input']?[payload?:AssetTrashActions[K]['input']]:[payload:AssetTrashActions[K]['input']]
)=>Promise<AssetTrashActions[K]['output']>;
export function validateAssetTrashEmpty(value:unknown):void{
  if(value!==undefined)throw Error(t('无效请求。'));
}
export function readAssetTrashLimit(value:unknown):number|undefined{
  if(value===undefined)return undefined;
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)throw Error(t('无效请求。'));
  const {limit}=value as {limit?:unknown};
  if(limit===undefined)return undefined;
  if(typeof limit!=='number'||!Number.isSafeInteger(limit)||limit<1||limit>10000)throw Error(t('无效请求。'));
  return limit;
}
export function readAssetTrashId(value:unknown):string{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)throw Error(t('无效请求。'));
  const {id}=value as {id?:unknown};
  if(typeof id!=='string'||!id.trim())throw Error(t('无效请求。'));
  return id;
}
