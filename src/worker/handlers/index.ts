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

export const WORKER_ACTION_HANDLERS: { [key: string]: WorkerActionHandler } = {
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
