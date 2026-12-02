import {t} from '../core/i18n';
import {assetEmbeds,parseAssetEmbed,validImageBox,type ImageOcclusionInput,type ImageOcclusionUndo} from '../core/image-occlusion';
import type {CardSavedBroadcast} from '../core/model';
import type {Repository} from './database';

export type ImageOcclusionSnapshot=ImageOcclusionUndo&{sourceId:string;assetId:string};
export interface ImageOcclusionPublication{
  undo?:ImageOcclusionSnapshot;
  saved:CardSavedBroadcast[];
  parents:Array<string|null>;
}
export interface ImageOcclusionRequest{
  (action:'saveImageOcclusion',payload:ImageOcclusionInput):Promise<ImageOcclusionSnapshot>;
  (action:'undoImageOcclusion',payload:ImageOcclusionSnapshot):Promise<void>;
}

function invalid():never{throw Error(t('无效请求。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function id(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
function section(value:unknown):ImageOcclusionInput['section']{
  if(value!=='question'&&value!=='answer')invalid();
  return value;
}
function offset(value:unknown):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<0)invalid();
  return value;
}

export function readOcclusionInput(input:unknown):ImageOcclusionInput{
  const value=record(input),{token,boxes}=value;
  if(typeof token!=='string'||!Array.isArray(boxes)||!boxes.every(validImageBox))invalid();
  return {id:id(value.id),section:section(value.section),from:offset(value.from),token,revision:offset(value.revision),boxes};
}

export function readOcclusionUndo(input:unknown):ImageOcclusionSnapshot{
  const value=record(input),{assetId}=value;
  if(typeof assetId!=='string'||!/^[a-f0-9]{64}$/.test(assetId)||!Array.isArray(value.created)||!Array.isArray(value.changes))invalid();
  const sourceId=id(value.sourceId),created=value.created.map(id);
  if(new Set(created).size!==created.length||created.includes(sourceId))invalid();
  const changes=value.changes.map(item=>{
    const change=record(item),idValue=id(change.id),{before,after}=change;
    if(typeof before!=='string'||typeof after!=='string'||before===after||created.includes(idValue))invalid();
    const area=section(change.section);
    if(idValue!==sourceId&&area!=='question')invalid();
    return {id:idValue,section:area,before,after};
  });
  if(new Set(changes.map(change=>JSON.stringify([change.id,change.section]))).size!==changes.length)invalid();
  return {sourceId,assetId,created,changes};
}

function changesOnlyImage(before:string,after:string,assetId:string,inSource:boolean):boolean{
  for(const match of before.matchAll(assetEmbeds)){
    const previous=parseAssetEmbed(match[0]),at=match.index!;
    if(previous?.assetId!==assetId)continue;
    const prefix=before.slice(0,at),suffix=before.slice(at+match[0].length);
    if(!after.startsWith(prefix)||!after.endsWith(suffix))continue;
    const replacement=parseAssetEmbed(after.slice(at,after.length-suffix.length));
    if(!replacement||replacement.assetId!==assetId||previous.display!==replacement.display||previous.name!==replacement.name)continue;
    if(inSource&&!previous.mask&&!replacement.mask)return true;
    if(!inSource&&previous.mask&&previous.mask.id===replacement.mask?.id)return true;
  }
  return false;
}

export function validateOcclusionUndo(repository:Repository,snapshot:ImageOcclusionSnapshot):Array<string|null>{
  const source=repository.getNode(snapshot.sourceId);
  if(!source||source.kind==='folder')throw Error(t('图片或卡片已变化，无法撤销遮挡。'));
  for(const change of snapshot.changes){
    const inSource=change.id===source.id;
    if(!changesOnlyImage(change.before,change.after,snapshot.assetId,inSource))invalid();
    if(!inSource){
      const child=repository.getNode(change.id);
      if(child?.kind!=='cloze'||child.sourceId!==source.id)throw Error(t('图片或卡片已变化，无法撤销遮挡。'));
    }
  }
  const parents=new Set<string|null>();
  for(const id of snapshot.created){
    const child=repository.getNode(id);
    if(child?.kind!=='cloze'||child.sourceId!==source.id||
      ![...child.content.matchAll(assetEmbeds)].some(match=>match[1]===snapshot.assetId&&parseAssetEmbed(match[0])?.mask))
      throw Error(t('图片或卡片已变化，无法撤销遮挡。'));
    parents.add(child.parentId);
  }
  return [...parents];
}

export function savedOcclusionCards(repository:Repository,changes:ImageOcclusionUndo['changes']):CardSavedBroadcast[]{
  return [...new Set(changes.map(change=>change.id))].flatMap(id=>{
    const node=repository.getNode(id);
    return node?[{id,revision:node.revision,content:node.content,answer:node.answer,documents:node.documents}]:[];
  });
}
