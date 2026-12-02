import {t} from '../core/i18n';
import type {CardRelationKey} from '../core/model';
import {validRelatedAnchor} from '../sync/memory-ops';
import type {CardRelations,MemoryEdge,RestorableRelation} from './card-relations';

type MemoryChange={before:MemoryEdge[];after:MemoryEdge[]};
type MemoryDrop={ids:string[];targetId:string;zone:'parent'|'child'}|{ids:string[];targetId:string;zone:'sibling';parentId:string};
export type RelatedZone='parent'|'child'|'sibling';
export interface RelatedCardRequest{id:string;targetId:string;relation?:RelatedZone}
export interface MemoryChildRequest{id:string;targetId:string;requirePrerequisite?:boolean;requireParentPrerequisite?:boolean}

export interface RelationActions{
  addRelatedCard:{input:RelatedCardRequest;output:boolean};
  addMemoryChild:{input:MemoryChildRequest;output:boolean};
  moveMemoryChild:{input:{id:string;parentId:string};output:ReturnType<CardRelations['moveMemoryChild']>};
  dropMemoryChild:{input:{draggedId:string;targetId:string};output:ReturnType<CardRelations['dropMemoryChild']>};
  dropMemoryParent:{input:{draggedId:string;targetId:string};output:ReturnType<CardRelations['dropMemoryParent']>};
  relateMemoryCards:{input:MemoryDrop;output:MemoryChange[]};
  restoreMemoryEdges:{input:MemoryChange|{changes:MemoryChange[]};output:boolean};
  removeCurrentCardRelations:{input:{id:string};output:ReturnType<CardRelations['removeCurrent']>};
  restoreCardRelations:{input:ReturnType<CardRelations['removeCurrent']>;output:boolean};
  removeAllCardRelations:{input:{id:string};output:number};
  removeCardRelation:{input:{id:string;relation:CardRelationKey};output:boolean};
}

export type RelationRequest=<K extends keyof RelationActions>(action:K,payload:RelationActions[K]['input'])=>Promise<RelationActions[K]['output']>;

function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
export function relationId(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
function list<T>(value:unknown,parse:(item:unknown)=>T):T[]{
  if(!Array.isArray(value))invalid();
  return value.map(parse);
}
function edge(value:unknown):MemoryEdge{
  const input=record(value),parentId=relationId(input.parentId),childId=relationId(input.childId);
  if(parentId===childId)invalid();
  return {parentId,childId};
}
export function relationKey(value:unknown):CardRelationKey{
  const input=record(value),kind=input.kind;
  if(kind!=='memory'&&kind!=='related')invalid();
  return {...edge(input),kind};
}
function restoredEdge(value:unknown):RestorableRelation{
  const input=record(value),key=relationKey(input);
  if(input.sourceId===undefined&&input.anchor===undefined)return key;
  const sourceId=relationId(input.sourceId),anchor=input.anchor;
  if(key.kind!=='related'||(sourceId!==key.parentId&&sourceId!==key.childId)||
    (anchor!==null&&!validRelatedAnchor(anchor)))invalid();
  return {...key,sourceId,anchor};
}
function memoryChange(value:unknown):MemoryChange{
  const input=record(value);
  return {before:list(input.before,edge),after:list(input.after,edge)};
}
export function readMemoryUndo(input:unknown):MemoryChange[]{
  const value=record(input);
  return 'changes' in value?list(value.changes,memoryChange):[memoryChange(value)];
}
export function readRelationUndo(input:unknown):RelationActions['restoreCardRelations']['input']{
  const value=record(input);
  return {removed:list(value.removed,restoredEdge),promoted:list(value.promoted,relationKey)};
}
export function readMemoryDrop(input:unknown):MemoryDrop{
  const value=record(input),zone=value.zone,ids=[...new Set(list(value.ids,relationId))],targetId=relationId(value.targetId);
  if(zone==='sibling')return {ids,targetId,zone,parentId:relationId(value.parentId)};
  if(zone!=='parent'&&zone!=='child')return invalid();
  return {ids,targetId,zone};
}
function flag(value:unknown):boolean|undefined{
  if(value===undefined)return undefined;
  if(typeof value!=='boolean')invalid();
  return value;
}
export function readRelatedCard(input:unknown):RelatedCardRequest{
  const value=record(input),relation=value.relation;
  if(relation!==undefined&&relation!=='parent'&&relation!=='child'&&relation!=='sibling')invalid();
  return {id:relationId(value.id),targetId:relationId(value.targetId),...(relation===undefined?{}:{relation})};
}
export function readMemoryChild(input:unknown):MemoryChildRequest{
  const value=record(input),requirePrerequisite=flag(value.requirePrerequisite),requireParentPrerequisite=flag(value.requireParentPrerequisite);
  if(requirePrerequisite&&requireParentPrerequisite)invalid();
  return {
    id:relationId(value.id),targetId:relationId(value.targetId),
    ...(requirePrerequisite===undefined?{}:{requirePrerequisite}),...(requireParentPrerequisite===undefined?{}:{requireParentPrerequisite}),
  };
}
