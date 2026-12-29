/** 三分区整树同步动作：收集、交换、冲突列表与选择落盘。 */
import { collectTrees, exchangeTrees, listTreeConflicts, resolveTreeConflict } from '../../sync/tree-sync';
import type { UnknownObject } from '../../data/contracts';
import type { WorkerAccess } from '../context';

type Replay = WorkerAccess<{ study: 'invalidate' | 'hierarchyChanged'; directory: 'invalidate' }>;
type StructureStore = {
  readonly dataDir: string;
  getSetting(key: string): unknown;
  setSetting(key: string, value: unknown): void;
};
type CollectCtx = { readonly repository: StructureStore };
type ExchangeCtx = Replay & { readonly repository: StructureStore };

export const STRUCTURE_HANDLERS = {
  syncStructureCollect: (ctx: CollectCtx) => collectTrees(ctx.repository),
  syncStructureExchange: async (ctx: ExchangeCtx, _payload: unknown, body: UnknownObject) => {
    const peer = typeof body.peerDeviceId === 'string' ? body.peerDeviceId : '';
    const result = exchangeTrees(ctx.repository, peer, body.trees as never);
    if (result.applied) {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    }
    return { applied: result.applied, trees: result.trees, conflicts: result.conflicts };
  },
  syncStructureConflicts: (ctx: CollectCtx) => listTreeConflicts(ctx.repository),
  syncStructureResolve: async (ctx: ExchangeCtx, payload: unknown) => {
    const body = payload as { peerDeviceId?: unknown; partition?: unknown; choice?: unknown };
    const partition = body.partition;
    if (partition !== 'todo' && partition !== 'system' && partition !== 'memory') throw Error('整树分区无效。');
    if (body.choice !== 'local' && body.choice !== 'remote') throw Error('整树裁决选项无效。');
    const result = resolveTreeConflict(
      ctx.repository,
      typeof body.peerDeviceId === 'string' ? body.peerDeviceId : '',
      partition,
      body.choice,
    );
    if (result.applied) {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    }
    return result;
  },
};
