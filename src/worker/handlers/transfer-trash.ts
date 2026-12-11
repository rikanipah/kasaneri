/** Worker 导入导出、合库与回收站动作处理器。 */
import { t } from '../../core/i18n';
import {
  readImportAnkiExport,
  readImportSourcePath,
  readRemoval,
  readRetentionDays,
  readTrashId,
} from '../../data/contracts';
import { Repository } from '../../data/database';
import { mergeLibraryIntoRepository } from '../../data/transfer';
import type { WorkerActionHandler } from '../context';

export const TRANSFER_TRASH_HANDLERS: { [key: string]: WorkerActionHandler } = {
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
    const result = ctx.repository.undoCreation(nodeId);
    ctx.directory.invalidate();
    if (isFolder) await ctx.study.hierarchyChanged();
    else ctx.study.invalidate();
    return result;
  },
  importAnkiExport: async (ctx, payload) => {
    const input = readImportAnkiExport(payload);
    const result = ctx.ops.data.importAnkiExport(input.bundle, input.media, true);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  importAnkiSource: async (ctx, payload) => {
    const input = readImportSourcePath(payload);
    const result = ctx.ops.data.importAnkiSource(input.sourcePath);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  mergeLibrary: async (ctx, payload) => {
    const input = payload as { sourceLibraryDir?: unknown; libraryName?: unknown } | null;
    if (!input || typeof input.sourceLibraryDir !== 'string' || !input.sourceLibraryDir.trim()) {
      throw Error(t('缺少资料库来源路径。'));
    }
    const name = typeof input.libraryName === 'string' ? input.libraryName : '';
    const result = ctx.ops.data.mergeLibrary(input.sourceLibraryDir, name);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  mergeIntoTargetLibrary: (_ctx, payload) => {
    const input = payload as {
      sourceLibraryDir?: unknown;
      targetLibraryDir?: unknown;
      libraryName?: unknown;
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
    const targetRepo = new Repository(input.targetLibraryDir);
    try {
      return mergeLibraryIntoRepository(targetRepo, input.sourceLibraryDir, name);
    } finally {
      targetRepo.close();
    }
  },
  exportCardsStage: (ctx, payload) => {
    const input = payload as { ids?: unknown; targetLibraryDir?: unknown } | null;
    if (
      !input ||
      !Array.isArray(input.ids) ||
      typeof input.targetLibraryDir !== 'string' ||
      !input.targetLibraryDir.trim()
    ) {
      throw Error(t('无效请求。'));
    }
    const ids = input.ids.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
    return ctx.ops.data.exportCards(ids, input.targetLibraryDir);
  },
  removeExportedCards: async (ctx, payload) => {
    const input = payload as { cardIds?: unknown; folderIds?: unknown } | null;
    if (!input || !Array.isArray(input.cardIds) || !Array.isArray(input.folderIds)) {
      throw Error(t('无效请求。'));
    }
    const cardIds = input.cardIds.filter((item): item is string => typeof item === 'string');
    const folderIds = input.folderIds.filter((item): item is string => typeof item === 'string');
    const result = ctx.ops.data.removeExportedNodes(cardIds, folderIds);
    ctx.directory.invalidate();
    await ctx.study.hierarchyChanged();
    ctx.ops.scheduleFtsFlush(200);
    return result;
  },
  importMarkdownToSystem: async (ctx, payload) => {
    const input = readImportSourcePath(payload);
    const result = ctx.ops.data.importMarkdownToSystem(input.sourcePath);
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
