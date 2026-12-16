/** Worker 卡片浏览目录与关系图谱查询动作处理器。 */
import type { CardCatalog } from '../../catalog';
import { queryGraphData } from '../../data/graph';
import type { WorkerActionHandler } from '../context';

export const CATALOG_GRAPH_HANDLERS: { [key: string]: WorkerActionHandler } = {
  catalog: (ctx, _payload, body) => ctx.catalog.list(body as Parameters<CardCatalog['list']>[0]),
  catalogTree: (ctx, _payload, body) => ctx.catalog.tree(body as Parameters<CardCatalog['tree']>[0]),
  graphData: (ctx, _payload, body) => queryGraphData(ctx.repository, body as Parameters<typeof queryGraphData>[1]),
};
