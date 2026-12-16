/** Worker 导入导出、合库与回收站动作处理器。 */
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
  readTrashId,
} from '../../data/contracts';
import { Repository } from '../../data/database';
import {
  exportSelectedCardsToDirectory,
  importAnkiExport,
  importAnkiSource,
  importMarkdownToSystem,
  mergeLibraryIntoRepository,
  mergeMovedCards,
  previewExportRemoval,
  removeExportedNodes,
} from '../../data/transfer';
import type { WorkerActionHandler } from '../context';

export const TRANSFER_TRASH_HANDLERS: { [key: string]: WorkerActionHandler } = {
  removeSelection: async (ctx, payload) => {
    const { selected, confirmed } = readRemovalSelection(payload);
    const expected = new Set(confirmed);
    ctx.repository.transaction(() => {
      const { roots, selected: count } = ctx.directory.removalRoots(selected);
      if (count !== selected.length || roots.length !== expected.size || roots.some(n => !expected.has(n.id)))
        throw Error(t('卡片状态已变化，请重新确认。'));
      ctx.repository.removeBatch(selected);
    });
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
  undoCreation: async (ctx, payload) => {
    const nodeId = readTrashId(payload);
    const isFolder = ctx.repository.getNode(nodeId)?.kind === 'folder';
    const result = ctx.repository.transaction(() => {
      const undone = ctx.repository.undoCreation(nodeId);
      ctx.study.undoDirectExcerpt(nodeId);
      return undone;
    });
    ctx.directory.invalidate();
    if (isFolder) await ctx.study.hierarchyChanged();
    else ctx.study.invalidate();
    const study = ctx.study.refresh('reading') ?? undefined;
    return study ? { ...result, study } : result;
  },
  importAnkiExport: async (ctx, payload) => {
    const input = readImportAnkiExport(payload);
    const result = importAnkiExport(ctx.repository, input.bundle, input.media, true, input.adoptParameters);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  importAnkiSource: async (ctx, payload) => {
    const input = readImportAnkiSource(payload);
    const result = importAnkiSource(ctx.repository, input.sourcePath, input.adoptParameters);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  mergeLibrary: async (ctx, payload) => {
    const { sourceLibraryDir, libraryName, adoptParameters } = readMergeLibrary(payload);
    const result = mergeLibraryIntoRepository(ctx.repository, sourceLibraryDir, libraryName ?? '', adoptParameters);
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
    const targetRepo = new Repository(input.targetLibraryDir);
    try {
      if (input.move === undefined)
        return mergeLibraryIntoRepository(targetRepo, input.sourceLibraryDir, name, adoptParameters);
      const result = mergeMovedCards(
        ctx.repository,
        targetRepo,
        input.sourceLibraryDir,
        name,
        input.move,
        adoptParameters,
      );
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
      ctx.ops.scheduleFtsFlush(200);
      return result;
    } finally {
      targetRepo.close();
    }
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
    if (input.previewRemoval === true) return previewExportRemoval(ctx.repository, ids);
    if (typeof input.targetLibraryDir !== 'string' || !input.targetLibraryDir.trim()) throw Error(t('无效请求。'));
    return exportSelectedCardsToDirectory(
      ctx.repository,
      ids,
      input.targetLibraryDir,
      input.source,
      input.expectedScope,
    );
  },
  removeExportedCards: async (ctx, payload) => {
    const input = payload as { cardIds?: unknown; folderIds?: unknown; move?: unknown; file?: unknown } | null;
    if (!input || !Array.isArray(input.cardIds) || !Array.isArray(input.folderIds)) {
      throw Error(t('无效请求。'));
    }
    const cardIds = input.cardIds.filter((item): item is string => typeof item === 'string');
    const folderIds = input.folderIds.filter((item): item is string => typeof item === 'string');
    const result = removeExportedNodes(ctx.repository, cardIds, folderIds, input.move, input.file);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  importMarkdownToSystem: async (ctx, payload) => {
    const input = readImportSourcePath(payload);
    const result = importMarkdownToSystem(ctx.repository, input.sourcePath);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  trashList: (ctx, _payload, body) => ctx.repository.trashList(Number(body.limit) || 200),
  trashRestore: async (ctx, payload) => {
    const result = ctx.repository.trashRestore(readTrashId(payload));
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
