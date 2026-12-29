/** Worker 导入导出、合库与回收站动作处理器。 */
import { cancellableWrite } from './cancellable-write';
import { t } from '../../core/i18n';
import {
  flag,
  readImportAnkiExport,
  readImportAnkiSource,
  readImportSourcePath,
  readMergeLibrary,
  readRemoval,
  readRemovalSelection,
  readRetentionDays,
  readFileSnapshotLimit,
  readFileSnapshotRestore,
  readTrashId,
  readTrashRestore,
} from '../../data/contracts';
import { withReadingPointSave } from '../../sync/content-sync';
import type { WorkerAccess, WorkerActionHandler, WorkerHandlers } from '../context';

type TrashHandlers = WorkerHandlers<{
  removeSelection: {
    repository: 'transaction' | 'removeBatch';
    directory: 'removalRoots' | 'invalidate';
    study: 'hierarchyChanged';
  };
  remove: { repository: 'remove'; directory: 'invalidate'; study: 'hierarchyChanged' };
  clearFolder: { repository: 'clearFolder'; directory: 'invalidate'; study: 'hierarchyChanged' };
  undoCreation: {
    repository: 'getNode' | 'transaction' | 'undoCreation';
    directory: 'invalidate';
    study: 'undoDirectExcerpt' | 'hierarchyChanged' | 'invalidate' | 'refresh';
  };
  fileSnapshotCompare: { repository: 'fileSnapshotCompare' };
  fileSnapshotList: { repository: 'fileSnapshotList' };
  fileSnapshotRestore: {
    repository: 'fileSnapshotRestore' | 'getNode';
    points: 'save';
    study: 'invalidate';
    directory: 'invalidate';
    ops: 'scheduleFtsFlush';
  };
  trashList: { repository: 'trashList' };
  trashRestore: { repository: 'trashRestore'; directory: 'invalidate'; study: 'hierarchyChanged' };
  trashPurge: { repository: 'trashPurge'; study: 'invalidate' };
  trashCleanup: { repository: 'trashCleanup'; study: 'config' | 'invalidate' };
}>;

// 装配时绑定当前库，传输动作只能调用自己需要的业务操作。
type TransferRefresh<
  Operation extends keyof ReturnType<typeof import('../repository-operations').bindRepositoryOperations>,
> = WorkerActionHandler<
  WorkerAccess<{
    directory: 'invalidate';
    study: 'hierarchyChanged' | (Operation extends 'mergeLibraryIntoRepository' ? 'reloadSettings' : never);
    ops: 'scheduleFtsFlush' | Operation;
  }>
>;
type TransferHandlers = {
  importAnkiExport: TransferRefresh<'importAnkiExport'>;
  importAnkiSource: TransferRefresh<'importAnkiSource'>;
  importMarkdownToSystem: TransferRefresh<'importMarkdownToSystem'>;
  mergeLibrary: TransferRefresh<'mergeLibraryIntoRepository'>;
  mergeIntoTargetLibrary: TransferRefresh<'mergeIntoTarget'>;
  exportCardsStage: WorkerActionHandler<
    WorkerAccess<{ ops: 'previewExportRemoval' | 'exportSelectedCardsToDirectory' }>
  >;
  removeExportedCards: TransferRefresh<'removeExportedNodes'>;
};

export const TRANSFER_TRASH_HANDLERS: TrashHandlers & TransferHandlers = {
  removeSelection: async (ctx, payload, body) => {
    const { selected, confirmed } = readRemovalSelection(payload);
    const expected = new Set(confirmed);
    const result = cancellableWrite(body.cancelBuffer, check =>
      ctx.repository.transaction(() => {
        const { roots, selected: count } = ctx.directory.removalRoots(selected);
        if (count !== selected.length || roots.length !== expected.size || roots.some(n => !expected.has(n.id)))
          throw Error(t('卡片状态已变化，请重新确认。'));
        return ctx.repository.removeBatch(selected, 'branch', check);
      }),
    );
    if (!result) return [];
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    return confirmed;
  },
  remove: async (ctx, payload) => {
    const { id: nodeId, mode } = readRemoval(payload);
    const result = ctx.repository.remove(nodeId, mode);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    return result;
  },
  clearFolder: async (ctx, payload) => {
    const result = ctx.repository.clearFolder(readTrashId(payload));
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    return result;
  },
  undoCreation: async (ctx, payload) => {
    const nodeId = readTrashId(payload);
    const isFolder = ctx.repository.getNode(nodeId)?.kind === 'folder';
    const result = ctx.repository.transaction(() => {
      const undone = ctx.repository.undoCreation(nodeId);
      ctx.study.undoDirectExcerpt(nodeId);
      return undone;
    });
    ctx.directory.invalidate();
    if (isFolder || result.restoredFromId) await ctx.study.hierarchyChanged();
    else ctx.study.invalidate();
    const study = ctx.study.refresh('reading') ?? undefined;
    return study ? { ...result, study } : result;
  },
  importAnkiExport: async (ctx, payload, body) => {
    const input = readImportAnkiExport(payload);
    const result = cancellableWrite(body.cancelBuffer, check =>
      ctx.ops.importAnkiExport(input.bundle, input.media, true, input.adoptParameters, check),
    );
    if (!result) return { cancelled: true };
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  importAnkiSource: async (ctx, payload, body) => {
    const input = readImportAnkiSource(payload);
    const result = cancellableWrite(body.cancelBuffer, check =>
      ctx.ops.importAnkiSource(input.sourcePath, input.adoptParameters, check),
    );
    if (!result) return { cancelled: true };
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  mergeLibrary: async (ctx, payload) => {
    const { sourceLibraryDir, libraryName, adoptParameters, batch } = readMergeLibrary(payload);
    const result = ctx.ops.mergeLibraryIntoRepository(sourceLibraryDir, libraryName ?? '', adoptParameters, batch);
    ctx.directory.invalidate();
    if (adoptParameters) await ctx.study.reloadSettings(false);
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  mergeIntoTargetLibrary: async (ctx, payload) => {
    const input = payload as {
      sourceLibraryDir?: unknown;
      targetLibraryDir?: unknown;
      libraryName?: unknown;
      move?: unknown;
      batch?: unknown;
      adoptParameters?: unknown;
    } | null;
    if (
      !input ||
      typeof input.sourceLibraryDir !== 'string' ||
      !input.sourceLibraryDir.trim() ||
      typeof input.targetLibraryDir !== 'string' ||
      !input.targetLibraryDir.trim()
    ) {
      throw Error(t('缺少资料库来源路径。'));
    }
    const name = typeof input.libraryName === 'string' ? input.libraryName : '';
    const adoptParameters = flag(input.adoptParameters);
    return ctx.ops.mergeIntoTarget(
      input.targetLibraryDir,
      input.sourceLibraryDir,
      name,
      input.move,
      adoptParameters,
      async () => {
        ctx.directory.invalidate();
        await ctx.study.hierarchyChanged();
        ctx.ops.scheduleFtsFlush(200);
      },
      flag(input.batch),
    );
  },
  exportCardsStage: (ctx, payload) => {
    const input = payload as {
      ids?: unknown;
      previewRemoval?: unknown;
      expectedScope?: unknown;
      targetLibraryDir?: unknown;
      source?: unknown;
    } | null;
    if (!input || !Array.isArray(input.ids)) throw Error(t('无效请求。'));
    const ids = input.ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    if (input.previewRemoval === true) return ctx.ops.previewExportRemoval(ids);
    if (typeof input.targetLibraryDir !== 'string' || !input.targetLibraryDir.trim()) throw Error(t('无效请求。'));
    return ctx.ops.exportSelectedCardsToDirectory(ids, input.targetLibraryDir, input.source, input.expectedScope);
  },
  removeExportedCards: async (ctx, payload) => {
    const input = payload as { cardIds?: unknown; folderIds?: unknown; move?: unknown; file?: unknown } | null;
    // Worker 消息不能依靠本地数组身份恢复凭据。拒绝整笔无效选择，不裁掉错误项再执行。
    const ids = (value: unknown): value is string[] =>
      Array.isArray(value) && value.every(id => typeof id === 'string' && id.trim().length > 0);
    if (
      !input ||
      !ids(input.cardIds) ||
      !ids(input.folderIds) ||
      !input.move ||
      typeof input.move !== 'object' ||
      Array.isArray(input.move) ||
      !input.file ||
      typeof input.file !== 'object' ||
      !('path' in input.file) ||
      !('stamp' in input.file) ||
      typeof input.file.path !== 'string' ||
      !input.file.path.trim() ||
      typeof input.file.stamp !== 'string' ||
      !input.file.stamp.trim()
    ) {
      throw Error(t('无效请求。'));
    }
    const result = ctx.ops.removeExportedNodes(input.cardIds, input.folderIds, input.move, {
      path: input.file.path,
      stamp: input.file.stamp,
    });
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  importMarkdownToSystem: async (ctx, payload, body) => {
    const input = readImportSourcePath(payload);
    const result = cancellableWrite(body.cancelBuffer, check =>
      ctx.ops.importMarkdownToSystem(input.sourcePath, check),
    );
    if (!result) return { cancelled: true };
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  fileSnapshotCompare: (ctx, payload) => ctx.repository.fileSnapshotCompare(readFileSnapshotRestore(payload)),
  fileSnapshotList: (ctx, payload) => ctx.repository.fileSnapshotList(readFileSnapshotLimit(payload)),
  fileSnapshotRestore: (ctx, payload) => {
    const input = readFileSnapshotRestore(payload);
    const result = withReadingPointSave(ctx.repository, input.nodeId, () => ctx.repository.fileSnapshotRestore(input));
    if (result.changed) {
      ctx.directory.invalidate();
      ctx.study.invalidate();
      ctx.ops.scheduleFtsFlush();
      return { ...result, card: ctx.repository.getNode(input.nodeId) };
    }
    return result;
  },
  trashList: (ctx, _payload, body) => ctx.repository.trashList(Number(body.limit) || 200),
  trashRestore: async (ctx, payload) => {
    const input = readTrashRestore(payload);
    const result = ctx.repository.trashRestore(
      input.id,
      input.batchStamp === undefined ? undefined : { deletedAt: input.batchStamp, verify: () => {}, batchOnly: true },
    );
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    return result;
  },
  trashPurge: (ctx, payload) => {
    ctx.repository.trashPurge(readTrashId(payload));
    ctx.study.invalidate();
    return true;
  },
  trashCleanup: (ctx, payload) => {
    const result = ctx.repository.trashCleanup(
      Date.now(),
      readRetentionDays(payload) ?? ctx.study.config().settings.trashRetentionDays,
    );
    ctx.study.invalidate();
    return result;
  },
};
