/** Worker 动作路由汇总表：按业务域聚合全部消息处理器。 */
import type { WorkerActionHandler } from '../context';
import { ANCHOR_HANDLERS } from './anchors';
import { CATALOG_GRAPH_HANDLERS } from './catalog-graph';
import { NODE_HANDLERS } from './nodes';
import { READING_HANDLERS } from './reading';
import { RELATION_HANDLERS } from './relations';
import { SETTINGS_HANDLERS } from './settings';
import { STUDY_HANDLERS } from './study';
import { SYNC_HANDLERS } from './sync';
import { TRANSFER_TRASH_HANDLERS } from './transfer-trash';

const handlers = {
  ...NODE_HANDLERS,
  ...ANCHOR_HANDLERS,
  ...RELATION_HANDLERS,
  ...STUDY_HANDLERS,
  ...READING_HANDLERS,
  ...CATALOG_GRAPH_HANDLERS,
  ...SYNC_HANDLERS,
  ...TRANSFER_TRASH_HANDLERS,
  ...SETTINGS_HANDLERS,
};

// 联合动作的共同调用者必须能满足所有入参。新增服务方法不自动流入分发层。
type Handlers = typeof handlers;
type ActionRequirements = { [K in keyof Handlers]: (ctx: Parameters<Handlers[K]>[0]) => void };
type RequiredServices = ActionRequirements[keyof Handlers] extends (ctx: infer C) => void ? C : never;

export interface WorkerRuntimeContext {
  readonly repository: RequiredServices['repository'];
  readonly study: RequiredServices['study'];
  readonly relations: RequiredServices['relations'];
  readonly directory: RequiredServices['directory'];
  readonly catalog: RequiredServices['catalog'];
  readonly ops: RequiredServices['ops'];
}

export const WORKER_ACTION_HANDLERS = handlers satisfies Record<string, WorkerActionHandler<WorkerRuntimeContext>>;

export function isWorkerAction(action: string): action is keyof typeof WORKER_ACTION_HANDLERS {
  return Object.hasOwn(WORKER_ACTION_HANDLERS, action);
}

export { clearExchange } from './clear-exchange';
