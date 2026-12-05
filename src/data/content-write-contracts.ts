import {validAttachmentDocument,type CardDocuments} from '../core/attachment-document';
import {t} from '../core/i18n';
import type {AnchorRangeUpdate,ConvertHighlightInput,SaveInput} from '../core/model';

type NodeKind='topic'|'material'|'cloze';

function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function id(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
function revision(value:unknown):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)invalid();
  return value;
}
function section(value:unknown):'question'|'answer'{
  if(value!=='question'&&value!=='answer')invalid();
  return value;
}
function optionalSection(value:unknown):'question'|'answer'|undefined{
  return value===undefined?undefined:section(value);
}
function documents(value:unknown):CardDocuments|undefined{
  if(value===undefined)return undefined;
  const input=record(value);
  if(!validAttachmentDocument(input.content as CardDocuments['content'])||
    !validAttachmentDocument(input.answer as CardDocuments['answer']))invalid();
  return input as unknown as CardDocuments;
}
function ranges(value:unknown):AnchorRangeUpdate['ranges']{
  if(!Array.isArray(value))invalid();
  return value.map(item=>{
    const range=record(item),start=range.start,end=range.end;
    if(typeof start!=='number'||!Number.isSafeInteger(start)||start<0||
      typeof end!=='number'||!Number.isSafeInteger(end)||end<=start)invalid();
    return {start,end};
  });
}
function anchorUpdate(value:unknown):AnchorRangeUpdate{
  const input=record(value),directed=input.directed;
  const update:AnchorRangeUpdate={
    id:id(input.id),section:optionalSection(input.section),
    ...(directed===undefined?{}:(typeof directed!=='boolean'&&directed!=='prerequisite'?invalid():{directed})),
    ranges:ranges(input.ranges),
  };
  if(input.expected!==undefined)update.expected=ranges(input.expected);
  return update;
}
export function readSaveInput(input:unknown):SaveInput{
  const value=record(input);
  const anchors=value.anchors;
  if(anchors!==undefined&&!Array.isArray(anchors))invalid();
  return {
    id:id(value.id),revision:revision(value.revision),
    content:typeof value.content==='string'?value.content:invalid(),
    answer:typeof value.answer==='string'?value.answer:invalid(),
    documents:documents(value.documents),
    ...(anchors===undefined?{}:{anchors:(anchors as unknown[]).map(anchorUpdate)}),
  };
}
export function readKindChange(input:unknown):{id:string;kind:NodeKind}{
  const value=record(input),kind=value.kind;
  if(kind!=='topic'&&kind!=='material'&&kind!=='cloze')invalid();
  return {id:id(value.id),kind};
}
export function readHighlightConversion(input:unknown):ConvertHighlightInput{
  const value=record(input),relation=value.relation,directed=value.directed;
  if(relation!=='parent'&&relation!=='sibling'&&relation!=='child')invalid();
  if(typeof directed!=='boolean')invalid();
  return {
    sourceId:id(value.sourceId),targetId:id(value.targetId),relation,
    section:section(value.section),revision:revision(value.revision),directed,
  };
}
