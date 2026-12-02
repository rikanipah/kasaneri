import {t} from '../core/i18n';
import type {Repository} from './database';

type ParentId=string|null;
type Move={id:string;parentId:ParentId};
type OrderChange=ReturnType<Repository['placeSiblings']>[number];
type BatchMove={ids:string[];parentId:ParentId;peerId?:string;includeFolders?:boolean;allowCardParent?:boolean;afterPeer?:boolean};
type BatchUndo={previous:Move[];expectedParentId:ParentId;order?:OrderChange[]};
type ParentMove={dragged:Move;target:Move};
type PositionedMove=Move&{position:number};
type ParentUndo={dragged:PositionedMove;target:PositionedMove;order:OrderChange[]};
type DirectoryChange={affectedParents:ParentId[]};
type BatchResult=DirectoryChange&{moved:Move[];order:OrderChange[]};

export interface DirectoryMoveActions{
  move:{input:Move;output:DirectoryChange};
  restoreMove:{input:Move&{expectedParentId:ParentId};output:DirectoryChange};
  moveCards:{input:BatchMove;output:BatchResult};
  restoreMovedCards:{input:BatchUndo;output:DirectoryChange};
  moveAsParent:{input:ParentMove;output:DirectoryChange&{undo:ParentUndo|null}};
  restoreParentMove:{input:ParentUndo;output:DirectoryChange};
}

export const DIRECTORY_MOVE_ACTIONS=['move','restoreMove','moveCards','restoreMovedCards','moveAsParent','restoreParentMove'] as const satisfies readonly (keyof DirectoryMoveActions)[];
type DirectoryMoveAction=keyof DirectoryMoveActions;
export type DirectoryMoveRequest=<K extends DirectoryMoveAction>(
  action:K,payload:DirectoryMoveActions[K]['input']
)=>Promise<DirectoryMoveActions[K]['output']>;

function invalid():never{throw Error(t('无效请求。'));}
function stale():never{throw Error(t('卡片位置已变化，无法撤销这次移动。'));}
function record(value:unknown):Record<string,unknown>{
  if(!value||typeof value!=='object'||Object.getPrototypeOf(value)!==Object.prototype)invalid();
  return value as Record<string,unknown>;
}
function id(value:unknown):string{
  if(typeof value!=='string'||!value.trim())invalid();
  return value;
}
function parentId(value:unknown):ParentId{return value===null?null:id(value);}
function flag(value:unknown):boolean|undefined{
  if(value!==undefined&&typeof value!=='boolean')invalid();
  return value;
}
function position(value:unknown):number{
  if(typeof value!=='number'||!Number.isSafeInteger(value))invalid();
  return value;
}
function moveInput(value:unknown):Move{
  const input=record(value);
  return {id:id(input.id),parentId:parentId(input.parentId)};
}
function positionedMove(value:unknown):PositionedMove{
  const input=record(value);
  return {...moveInput(input),position:position(input.position)};
}
function moves(value:unknown):Move[]{
  if(!Array.isArray(value))invalid();
  const rows=value.map(moveInput);
  if(new Set(rows.map(row=>row.id)).size!==rows.length)invalid();
  return rows;
}
function ordering(value:unknown):OrderChange[]{
  if(value===undefined)return [];
  if(!Array.isArray(value))invalid();
  const rows=value.map(item=>{
    const row=record(item);
    return {id:id(row.id),before:position(row.before),after:position(row.after)};
  });
  if(new Set(rows.map(row=>row.id)).size!==rows.length)invalid();
  return rows;
}
function change(...parents:ParentId[]):DirectoryChange{return {affectedParents:[...new Set(parents)]};}

function moveBatch(repository:Repository,input:BatchMove):BatchResult{
  const {parentId,peerId}=input,selection=new Set(input.ids);
  const moved=[...selection].flatMap(id=>{
    const node=repository.getNode(id);
    if(!node||node.kind==='folder'&&!input.includeFolders)throw Error(t('选择中有不存在的卡片。'));
    if(repository.path(id).some(parent=>parent.id!==id&&selection.has(parent.id)))return [];
    if(node.parentId===parentId&&!peerId)return [];
    return [{id,parentId:node.parentId}];
  });
  for(const node of moved)repository.move(node.id,parentId,undefined,peerId,input.allowCardParent);
  const order=peerId&&moved.length?repository.placeSiblings(parentId,moved.map(node=>node.id),peerId,!!input.afterPeer):[];
  return {moved,order,...(moved.length?change(parentId,...moved.map(node=>node.parentId)):change())};
}

function restoreBatch(repository:Repository,previous:Move[],expectedParentId:ParentId,order:OrderChange[]):DirectoryChange{
  for(const {id,after} of order){
    const row=repository.query('SELECT parent_id,position FROM nodes WHERE id=? AND deleted_at IS NULL').get(id);
    if(!row||row.parent_id!==expectedParentId||row.position!==after)stale();
  }
  for(const move of previous)repository.move(move.id,move.parentId,{expectedParentId});
  for(const {id,before} of order)repository.query('UPDATE nodes SET position=? WHERE id=?').run(before,id);
  return previous.length||order.length?change(expectedParentId,...previous.map(node=>node.parentId)):change();
}

export function writeDirectoryMove(repository:Repository,action:DirectoryMoveAction,payload:unknown):
  DirectoryMoveActions[DirectoryMoveAction]['output']{
  const input=record(payload);
  switch(action){
    case 'move':
    case 'restoreMove':{
      const move=moveInput(input);
      const restore=action==='restoreMove'?{expectedParentId:parentId(input.expectedParentId)}:undefined;
      return repository.transaction(()=>{
        const node=repository.getNode(move.id);
        if(!node)throw Error(t('目标位置不存在。'));
        if(restore&&node.parentId!==restore.expectedParentId)stale();
        if(node.parentId===move.parentId)return change();
        repository.move(move.id,move.parentId,restore);
        return change(node.parentId,move.parentId);
      });
    }
    case 'moveCards':{
      if(!Array.isArray(input.ids))invalid();
      const move={ids:input.ids.map(id),parentId:parentId(input.parentId),
        peerId:input.peerId===undefined?undefined:id(input.peerId),includeFolders:flag(input.includeFolders),
        allowCardParent:flag(input.allowCardParent),afterPeer:flag(input.afterPeer)};
      return repository.transaction(()=>moveBatch(repository,move));
    }
    case 'restoreMovedCards':{
      const previous=moves(input.previous),expected=parentId(input.expectedParentId),order=ordering(input.order);
      return repository.transaction(()=>restoreBatch(repository,previous,expected,order));
    }
    case 'moveAsParent':{
      const dragged=moveInput(input.dragged),target=moveInput(input.target);
      if(dragged.id===target.id)invalid();
      return repository.transaction(()=>{
        for(const row of [dragged,target]){
          if(repository.getNode(row.id)?.parentId!==row.parentId)throw Error(t('卡片位置已变化，请重试。'));
        }
        if(target.parentId===dragged.id)return {undo:null,...change()};
        const step=moveBatch(repository,{ids:[dragged.id],parentId:target.parentId,peerId:target.id,
          includeFolders:true,allowCardParent:true});
        repository.move(target.id,dragged.id,undefined,undefined,true);
        const undo={
          dragged:{...dragged,position:repository.getNode(dragged.id)!.position},
          target:{...target,position:repository.getNode(target.id)!.position},
          order:step.order,
        };
        return {undo,...change(dragged.parentId,target.parentId,dragged.id)};
      });
    }
    case 'restoreParentMove':{
      if(!Array.isArray(input.order))invalid();
      const dragged=positionedMove(input.dragged),target=positionedMove(input.target),order=ordering(input.order);
      if(dragged.id===target.id)invalid();
      return repository.transaction(()=>{
        if(repository.getNode(dragged.id)?.position!==dragged.position||repository.getNode(target.id)?.position!==target.position)stale();
        repository.move(target.id,target.parentId,{expectedParentId:dragged.id});
        restoreBatch(repository,[dragged],target.parentId,order);
        return change(dragged.parentId,target.parentId,dragged.id);
      });
    }
  }
}
