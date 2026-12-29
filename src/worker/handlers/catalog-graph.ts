/** Worker 卡片浏览目录与关系图谱查询动作处理器。 */
import type { CardCatalog } from '../../catalog';
import { queryGraphData } from '../../data/graph';
import type { WorkerHandlers, WorkerActionHandler } from '../context';

export const CATALOG_GRAPH_HANDLERS: WorkerHandlers<{
  catalog: { catalog: 'list' };
  catalogTree: { catalog: 'tree' };
  allTags: { catalog: 'allTags' };
}> & { graphData: WorkerActionHandler<{ readonly repository: Parameters<typeof queryGraphData>[0] }> } = {
  catalog: (ctx, _payload, body) => ctx.catalog.list(body as Parameters<CardCatalog['list']>[0]),
  catalogTree: (ctx, _payload, body) => ctx.catalog.tree(body as Parameters<CardCatalog['tree']>[0]),
  allTags: ctx => ctx.catalog.allTags(),
  graphData: (ctx, _payload, body) => queryGraphData(ctx.repository, body as Parameters<typeof queryGraphData>[1]),
};
