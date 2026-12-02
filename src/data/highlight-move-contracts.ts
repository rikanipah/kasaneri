import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {validAttachmentDocument,type AttachmentDocument} from '../core/attachment-document';
import {t} from '../core/i18n';
import type {CardSavedBroadcast,HighlightPasteInput,HighlightPasteResult,HighlightPasteUndo,Material} from '../core/model';

type SignedUndo=HighlightPasteUndo&{proof:string};
type RestoredHighlight={revision:number;document:AttachmentDocument};
type PastedHighlight=Omit<HighlightPasteResult,'undo'>&{undo:SignedUndo};
export interface HighlightMoveRequest{
  (action:'pasteHighlight',payload:HighlightPasteInput):Promise<PastedHighlight>;
  (action:'undoHighlightPaste',payload:SignedUndo):Promise<RestoredHighlight>;
}
export interface HighlightMovePublication{
  response:PastedHighlight|RestoredHighlight;
  saved:CardSavedBroadcast;
  parents:Array<string|null>;
}

const key=randomBytes(32);
function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function id(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
function offset(value:unknown):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)invalid();
  return value;
}
function section(value:unknown):HighlightPasteInput['section']{
  if(value!=='question'&&value!=='answer')invalid();
  return value;
}
function document(value:unknown):AttachmentDocument{
  const parsed=value as AttachmentDocument;
  if(!validAttachmentDocument(parsed))invalid();
  return parsed;
}
export function readHighlightMove(input:unknown):HighlightPasteInput{
  const value=record(input),from=offset(value.from),to=offset(value.to);
  if(to<from)invalid();
  return {
    childId:id(value.childId),sourceId:id(value.sourceId),sourceSection:section(value.sourceSection),
    targetId:id(value.targetId),targetRevision:offset(value.targetRevision),section:section(value.section),
    from,to,document:document(value.document),expectedDocument:document(value.expectedDocument),
  };
}
function sign(value:unknown):Buffer{
  return createHmac('sha256',key).update(JSON.stringify(value)).digest();
}
export function signedHighlightMove(undo:HighlightPasteUndo):SignedUndo{
  return {...undo,proof:sign(undo).toString('hex')};
}
export function readHighlightMoveUndo(input:unknown):HighlightPasteUndo{
  const {proof,...undo}=record(input);
  if(typeof proof!=='string'||!/^[0-9a-f]{64}$/.test(proof)||!timingSafeEqual(Buffer.from(proof,'hex'),sign(undo)))invalid();
  return undo as unknown as HighlightPasteUndo;
}
export function highlightMovePublication(response:HighlightMovePublication['response'],card:Material,undo:HighlightPasteUndo):HighlightMovePublication{
  const {id,revision,content,answer,documents}=card;
  return {response,saved:{id,revision,content,answer,documents},parents:[...new Set([undo.previousParentId,undo.targetId])]};
}
