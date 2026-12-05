import {t} from '../core/i18n';
import type {CardRelationKey,RelationRole} from '../core/model';
import {validRelatedAnchor} from '../sync/memory-ops';
import type {CardRelations,MemoryEdge,RestorableRelation} from './card-relations';

type MemoryChange={before:MemoryEdge[];after:MemoryEdge[]};
export type RemovedPrerequisite={id:string;prerequisiteId:string};
type RelationRemoval=ReturnType<CardRelations['removeCurrent']>&{prerequisites?:RemovedPrerequisite[]};
type MemoryDrop={ids:string[];targetId:string;add?:boolean}&({zone:'parent'|'child'}|{zone:'sibling';parentId?:string});

export interface RelatedCardRequest{id:string;targetId:string;relation?:RelationRole}

export interface MemoryChildRequest{id:string;targetId:string;requirePrerequisite?:boolean;requireParentPrerequisite?:boolean}

export interface RelationActions{
  addRelatedCard:{input:RelatedCardRequest;output:boolean};
  addMemoryChild:{input:MemoryChildRequest;output:boolean};
  addMemoryPrerequisites:{input:{id:string;targetIds:string[];role:'parent'|'child'};output:boolean};
  addHighlightMemoryRelation:{input:Parameters<CardRelations['addHighlightMemoryRelation']>[0];output:boolean};
  moveMemoryChild:{input:{id:string;parentId:string};output:ReturnType<CardRelations['moveMemoryChild']>};
  dropMemoryChild:{input:{draggedId:string;targetId:string};output:ReturnType<CardRelations['dropMemoryChild']>};
  dropMemoryParent:{input:{draggedId:string;targetId:string};output:ReturnType<CardRelations['dropMemoryParent']>};
  relateMemoryCards:{input:MemoryDrop;output:MemoryChange[]};
  restoreMemoryEdges:{input:MemoryChange|{changes:MemoryChange[]};output:boolean};
  removeCurrentCardRelations:{input:{id:string}|{ids:string[]};output:RelationRemoval};
  restoreCardRelations:{input:RelationRemoval;output:boolean};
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
function edge(value:unknown):{parentId:string;childId:string}{
  const input=record(value),parentId=relationId(input.parentId),childId=relationId(input.childId);
  if(parentId===childId)invalid();
  return {parentId,childId};
}
export function relationKey(value:unknown):CardRelationKey{
  const input=record(value),kind=input.kind;
  if(kind!=='memory'&&kind!=='related'&&kind!=='sibling')invalid();
  return {...edge(input),kind};
}
function restoredEdge(value:unknown):RestorableRelation{
  const input=record(value),key=relationKey(input);
  const relatedRole=input.relatedRole;
  if(relatedRole!==undefined&&(key.kind!=='related'||(relatedRole!=='parent'&&relatedRole!=='child'&&relatedRole!=='sibling')))invalid();
  const restored:RestorableRelation={...key,...(relatedRole===undefined?{}:{relatedRole:relatedRole as RelationRole})};
  if(input.sourceId===undefined&&input.anchor===undefined)return restored;
  const sourceId=relationId(input.sourceId),anchor=input.anchor;
  if(key.kind!=='related'||(sourceId!==key.parentId&&sourceId!==key.childId)||
    (anchor!==null&&!validRelatedAnchor(anchor)))invalid();
  return {...restored,sourceId,anchor};
}
function memoryChange(value:unknown):MemoryChange{
  const input=record(value);
  const parse=(value:unknown):MemoryEdge=>{
    const candidate=record(value),ids=edge(candidate);
    if(candidate.kind!==undefined&&candidate.kind!=='sibling')invalid();
    if(candidate.kind!=='sibling')return ids;
    const [parentId,childId]=[ids.parentId,ids.childId].sort();
    return {parentId,childId,kind:'sibling'};
  };
  return {before:list(input.before,parse),after:list(input.after,parse)};
}
export function readMemoryUndo(input:unknown):MemoryChange[]{
  const value=record(input);
  return 'changes' in value?list(value.changes,memoryChange):[memoryChange(value)];
}
export function readRelationUndo(input:unknown):RelationActions['restoreCardRelations']['input']{
  const value=record(input);
  const prerequisites=value.prerequisites===undefined?undefined:list(value.prerequisites,item=>{
    const row=record(item),id=relationId(row.id),prerequisiteId=relationId(row.prerequisiteId);
    if(id===prerequisiteId)invalid();
    return {id,prerequisiteId};
  });
  return {removed:list(value.removed,restoredEdge),promoted:list(value.promoted,relationKey),prerequisites};
}
export function readRelationSelection(input:unknown):string[]{
  const value=record(input);
  const ids='ids' in value?list(value.ids,relationId):[relationId(value.id)];
  if(!ids.length||ids.length>10000)invalid();
  return [...new Set(ids)];
}
export function readMemoryDrop(input:unknown):MemoryDrop{
  const value=record(input),zone=value.zone,ids=[...new Set(list(value.ids,relationId))],targetId=relationId(value.targetId);
  const add=value.add===undefined?{}:{add:flag(value.add)};
  if(zone==='sibling')return {ids,targetId,zone,...add,...(value.parentId===undefined?{}:{parentId:relationId(value.parentId)})};
  if(zone!=='parent'&&zone!=='child')return invalid();
  return {ids,targetId,zone,...add};
}
export function readHighlightMemoryRelation(input:unknown):RelationActions['addHighlightMemoryRelation']['input']{
  const value=record(input),{section,kind,role}=value;
  if(section!=='question'&&section!=='answer')invalid();
  if(kind!=='related'&&kind!=='prerequisite'&&kind!=='memory')invalid();
  if((role!=='parent'&&role!=='sibling'&&role!=='child')||(kind==='prerequisite'&&role==='sibling'))invalid();
  return {sourceId:relationId(value.sourceId),focusId:relationId(value.focusId),targetId:relationId(value.targetId),section,kind,role};
}
export function readMemoryPrerequisites(input:unknown):RelationActions['addMemoryPrerequisites']['input']{
  const value=record(input),id=relationId(value.id),role=value.role;
  if(role!=='parent'&&role!=='child')invalid();
  const targetIds=[...new Set(list(value.targetIds,relationId))];
  if(!targetIds.length||targetIds.includes(id))invalid();
  return {id,targetIds,role};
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
