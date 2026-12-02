import {validAttachmentDocument,type CardDocuments} from '../core/attachment-document';
import {t} from '../core/i18n';
import type {CreateInput,NodeKind} from '../core/model';

export type CardKind=Exclude<NodeKind,'folder'>;
export interface CreateMemoryChildRequest{id:string;title:string;kind?:CardKind}
export interface RenameRequest{id:string;title:string}

function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function id(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
function optionalText(value:unknown):string|undefined{
  if(value===undefined)return undefined;
  if(typeof value!=='string')invalid();
  return value;
}
function optionalCardKind(value:unknown):CardKind|undefined{
  if(value===undefined)return undefined;
  if(value!=='topic'&&value!=='material'&&value!=='cloze')invalid();
  return value;
}
function offset(value:unknown):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)invalid();
  return value;
}
function documents(value:unknown):CardDocuments|undefined{
  if(value===undefined)return undefined;
  const input=record(value);
  if(!validAttachmentDocument(input.content as CardDocuments['content'])||
    !validAttachmentDocument(input.answer as CardDocuments['answer']))invalid();
  return input as unknown as CardDocuments;
}
export function readCreateRequest(input:unknown):CreateInput{
  const value=record(input),kind=value.kind;
  if(kind!=='folder'&&kind!=='topic'&&kind!=='material'&&kind!=='cloze')invalid();
  const rawParentId=value.parentId;
  let parentId:string|null=null;
  if(rawParentId===undefined){
    if(kind!=='folder')invalid();
  }else if(rawParentId===null){
    parentId=null;
  }else if(typeof rawParentId==='string'&&rawParentId.trim()){
    parentId=rawParentId;
  }else invalid();
  const title=optionalText(value.title);
  if(title!==undefined&&!title.trim())invalid();
  const content=optionalText(value.content),answer=optionalText(value.answer);
  const prerequisite=value.prerequisite;
  if(prerequisite!==undefined&&prerequisite!=='parent'&&prerequisite!=='child')invalid();
  const section=value.section;
  if(section!==undefined&&section!=='question'&&section!=='answer')invalid();
  const from=value.from,to=value.to;
  if((from===undefined)!==(to===undefined))invalid();
  if(from!==undefined){
    if(offset(from)>offset(to))invalid();
    if(from!==to&&value.revision===undefined)invalid();
  }
  const sourceId=optionalText(value.sourceId);
  if((sourceId!==undefined||value.revision!==undefined)&&(from===undefined||to===undefined))invalid();
  if(prerequisite!==undefined&&(kind!=='cloze'||sourceId===undefined||from===undefined||to===undefined||
    from===to||value.revision===undefined))invalid();
  const wrapId=optionalText(value.wrapId);
  if(wrapId!==undefined&&!wrapId.trim())invalid();
  return {
    parentId,kind,
    ...(title===undefined?{}:{title}),...(content===undefined?{}:{content}),...(answer===undefined?{}:{answer}),
    ...(from===undefined?{}:{from:offset(from),to:offset(to)}),
    ...(section===undefined?{}:{section}),...(value.revision===undefined?{}:{revision:offset(value.revision)}),
    ...(sourceId===undefined?{}:{sourceId}),...(prerequisite===undefined?{}:{prerequisite}),
    ...(wrapId===undefined?{}:{wrapId}),documents:documents(value.documents),
  };
}
export function readCreateMemoryChild(input:unknown):CreateMemoryChildRequest{
  const value=record(input);
  return {id:id(value.id),title:typeof value.title==='string'&&value.title.trim()?value.title:invalid(),
    kind:optionalCardKind(value.kind)};
}
export function readRenameRequest(input:unknown):RenameRequest{
  const value=record(input);
  return {id:id(value.id),title:typeof value.title==='string'&&value.title.trim()?value.title:invalid()};
}
