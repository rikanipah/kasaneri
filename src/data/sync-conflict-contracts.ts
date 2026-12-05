import {t} from '../core/i18n';
import type {SyncConflictChoice,SyncConflictResolution,SyncStructureResolutionInput} from '../core/model';
import {isSyncSettingKey,type SettingsSnapshot} from '../settings/sync';
import type {ContentJournal} from '../sync/content-journal';
import {isVersionId} from '../sync/content-versions';
import type {SyncConflict,SyncOp} from '../sync/engine';
import {isConflictFile} from '../sync/resolve-conflict';

export interface SyncChooseContentInput{nodeId:string;heads:string[];selected:string}
export interface SyncDiscardContentInput{nodeId:string}
export interface SyncResolveConflictInput{file:string;conflict:SyncConflict;choice:SyncConflictChoice}
export interface SyncSettingsResolveInput{key:string;choice:'local'|'remote';deviceId?:string}
export interface SyncRememberConflictInput{detail:SyncConflict;peer:string;file?:string}
export interface SyncArchiveConflictInput{file:string;reason:string}
export interface SyncContentCursorInput{deviceId:string;indexId:string;seq:number}
export interface SyncConflictActions{
  syncChooseContent:{input:SyncChooseContentInput;output:ReturnType<ContentJournal['apply']>};
  syncDiscardContent:{input:SyncDiscardContentInput;output:ReturnType<ContentJournal['discard']>};
  syncResolveStructure:{input:SyncStructureResolutionInput;output:ReturnType<ContentJournal['resolveStructure']>};
  syncResolveConflict:{input:SyncResolveConflictInput;output:SyncConflictResolution};
  syncSettingsResolve:{input:SyncSettingsResolveInput;output:SettingsSnapshot};
  syncRememberConflict:{input:SyncRememberConflictInput;output:true};
  syncArchiveConflict:{input:SyncArchiveConflictInput;output:true};
  syncContentPeerSeqSave:{input:SyncContentCursorInput;output:true};
  syncContentAcknowledge:{input:SyncContentCursorInput;output:boolean};
}
export type SyncConflictRequest=<K extends keyof SyncConflictActions>(
  action:K,payload:SyncConflictActions[K]['input'])=>Promise<SyncConflictActions[K]['output']>;

const MAX_HEADS=64,MAX_SYNC_ID=200,MAX_REASON=500;
const SCHEDULE_KINDS=new Set(['fsrs','reading','schedule']);

function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function text(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
function readConflictOp(value:unknown):SyncOp{
  const op=record(value);
  text(op.id);text(op.nodeId);
  if(typeof op.kind!=='string'||!SCHEDULE_KINDS.has(op.kind))invalid();
  if(typeof op.afterState!=='string')invalid();
  if(typeof op.reviewedAt!=='number'||!Number.isFinite(op.reviewedAt))invalid();
  return op as unknown as SyncOp;
}

export function readSyncChooseContent(input:unknown):SyncChooseContentInput{
  const value=record(input),nodeId=text(value.nodeId);
  if(!Array.isArray(value.heads)||value.heads.length<2||value.heads.length>MAX_HEADS||!value.heads.every(isVersionId))invalid();
  const heads=[...new Set(value.heads)];
  if(heads.length<2)invalid();
  const selected=value.selected;
  if(!isVersionId(selected)||!heads.includes(selected))invalid();
  return {nodeId,heads,selected};
}
export function readSyncResolveStructure(input:unknown):SyncStructureResolutionInput{
  const value=record(input),nodeId=text(value.nodeId),{headId,choice}=value;
  if(!isVersionId(headId)||(choice!=='local'&&choice!=='incoming'&&choice!=='keep-deleted'&&choice!=='recreate')||!Array.isArray(value.childIds))invalid();
  const childIds=value.childIds.map(text);
  if(new Set(childIds).size!==childIds.length||childIds.includes(nodeId))invalid();
  return {nodeId,headId,choice,childIds};
}
export function readSyncDiscardContent(input:unknown):SyncDiscardContentInput{
  const value=record(input);
  return {nodeId:text(value.nodeId)};
}
export function readSyncResolveConflict(input:unknown):SyncResolveConflictInput{
  const value=record(input),file=value.file,choice=value.choice;
  if(!isConflictFile(file)||(choice!=='local'&&choice!=='incoming'))invalid();
  const conflict=record(value.conflict);
  text(conflict.nodeId);
  readConflictOp(conflict.local);
  readConflictOp(conflict.incoming);
  return {file,conflict:conflict as unknown as SyncConflict,choice};
}
export function readSyncSettingsResolve(input:unknown):SyncSettingsResolveInput{
  const value=record(input),key=value.key,choice=value.choice;
  if(typeof key!=='string'||!isSyncSettingKey(key)||(choice!=='local'&&choice!=='remote'))invalid();
  const deviceId=value.deviceId===undefined?undefined:text(value.deviceId);
  return deviceId===undefined?{key,choice}:{key,choice,deviceId};
}
export function readSyncRememberConflict(input:unknown):SyncRememberConflictInput{
  const value=record(input),detail=record(value.detail);
  text(detail.nodeId);
  if(typeof detail.opId!=='string'||!detail.opId.trim())invalid();
  if(typeof detail.opAt!=='number'||!Number.isFinite(detail.opAt))invalid();
  readConflictOp(detail.incoming);
  if(detail.local!==null&&detail.local!==undefined)readConflictOp(detail.local);
  const peer=value.peer===undefined?'':value.peer;
  if(typeof peer!=='string'||peer.length>MAX_SYNC_ID)invalid();
  if(value.file!==undefined&&!isConflictFile(value.file))invalid();
  return value.file===undefined
    ? {detail:detail as unknown as SyncConflict,peer}
    : {detail:detail as unknown as SyncConflict,peer,file:value.file};
}
export function readSyncArchiveConflict(input:unknown):SyncArchiveConflictInput{
  const value=record(input);
  if(!isConflictFile(value.file))invalid();
  const reason=value.reason===undefined?'':value.reason;
  if(typeof reason!=='string'||reason.length>MAX_REASON)invalid();
  return {file:value.file,reason};
}
export function readSyncContentCursor(input:unknown):SyncContentCursorInput{
  const value=record(input);
  const deviceId=text(value.deviceId),indexId=text(value.indexId);
  if(deviceId.length>MAX_SYNC_ID||indexId.length>MAX_SYNC_ID)invalid();
  const seq=value.seq;
  if(typeof seq!=='number'||!Number.isSafeInteger(seq)||seq<0)invalid();
  return {deviceId,indexId,seq};
}
