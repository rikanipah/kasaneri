import {t} from '../core/i18n';
import type {DirectedHighlightInput} from '../core/model';

export type AnchorSection='question'|'answer';
export type DirectoryScope='parent'|'child'|'sibling';
export interface AnchorSetRequest{
  id:string;
  from:number;
  to:number;
  sourceId?:string;
  sourceRevision?:number;
  section?:AnchorSection;
  directoryScope?:DirectoryScope;
}
export interface HighlightRemovalRequest{id:string;sourceId?:string;prerequisite?:true}

export interface AnchorActions{
  setAnchor:{input:AnchorSetRequest;output:{quote:string;start:number}};
  setDirectedHighlight:{input:DirectedHighlightInput;output:{quote:string;start:number}};
  removeHighlight:{input:HighlightRemovalRequest;output:boolean};
}
export type AnchorRequest=<K extends keyof AnchorActions>(action:K,payload:AnchorActions[K]['input'])=>Promise<AnchorActions[K]['output']>;

function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function id(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
function optionalId(value:unknown):string|undefined{
  return value===undefined?undefined:id(value);
}
function offset(value:unknown):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)invalid();
  return value;
}
function optionalRevision(value:unknown):number|undefined{
  return value===undefined?undefined:offset(value);
}
function section(value:unknown):AnchorSection{
  if(value!=='question'&&value!=='answer')invalid();
  return value;
}
function optionalSection(value:unknown):AnchorSection|undefined{
  return value===undefined?undefined:section(value);
}
function optionalScope(value:unknown):DirectoryScope|undefined{
  if(value===undefined)return undefined;
  if(value!=='parent'&&value!=='child'&&value!=='sibling')invalid();
  return value;
}
export function readAnchorSet(input:unknown):AnchorSetRequest{
  const value=record(input),from=offset(value.from),to=offset(value.to);
  if(to<=from)invalid();
  const directoryScope=optionalScope(value.directoryScope);
  if(directoryScope!==undefined&&(value.sourceId===undefined||value.sourceRevision===undefined))invalid();
  return {
    id:id(value.id),from,to,
    sourceId:optionalId(value.sourceId),sourceRevision:optionalRevision(value.sourceRevision),
    section:optionalSection(value.section),directoryScope,
  };
}
export function readDirectedHighlight(input:unknown):DirectedHighlightInput{
  const value=record(input),from=offset(value.from),to=offset(value.to);
  const {relation,prerequisite}=value;
  if(prerequisite!==undefined&&(relation!==undefined||
     (prerequisite!==true&&prerequisite!=='parent'&&prerequisite!=='child')))invalid();
  if(to<=from||(relation!==undefined&&relation!=='parent'&&relation!=='sibling'&&relation!=='child'))invalid();
  return {
    sourceId:id(value.sourceId),targetId:id(value.targetId),from,to,
    section:section(value.section),revision:offset(value.revision),...(relation===undefined?{}:{relation}),
    ...(prerequisite===undefined?{}:{prerequisite}),
  };
}
export function readHighlightRemoval(input:unknown):HighlightRemovalRequest{
  const value=record(input);
  if(value.prerequisite!==undefined&&(value.prerequisite!==true||value.sourceId===undefined))invalid();
  return {id:id(value.id),sourceId:optionalId(value.sourceId),...(value.prerequisite===true?{prerequisite:true}:{})};
}
