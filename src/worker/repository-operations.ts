/** 主库操作在装配端绑定，处理器只获得各自需要的函数。 */
import { callRustDomain } from '../core/rust-core';
import { t } from '../core/i18n';
import { applySyncDecisions, resolveSyncConflict } from '../sync/conflicts';
import {
  applySyncOps,
  isValidIncomingSyncOp,
  includeEnrollmentFollowers,
  pendingDecisionOps,
  replayPendingSyncOps,
  resolveClearRatings,
} from '../sync/op-reducers';
import { reconcileAdjustments } from '../sync/content-sync';
import { replayClearedRatings } from '../study/clear-replay';
import { clearExchange } from './handlers';
import { Repository } from '../data/database';
import {
  exportSelectedCardsToDirectory,
  importAnkiExport,
  importAnkiSource,
  importMarkdownToSystem,
  mergeLibraryIntoRepository,
  mergeMovedCards,
  previewExportRemoval,
  removeExportedNodes,
} from '../data/transfer';
import { saveImageOcclusion, undoImageOcclusion } from '../data/image-occlusion';
import { savedOcclusionCards, validateOcclusionUndo } from '../data/contracts';

// 这些业务函数接收完整主库。仅在 Worker 初始化时绑定一次，动作处理器不接触其仓储。
export function bindRepositoryOperations(repository: Repository) {
  // 保持调度器绑定的仓储身份和既有事务边界，处理器不能替换重放器或跳过补偿。
  function applyWithAdjustments(ops: Parameters<typeof applySyncOps>[1], source?: { peer: string; deviceId: string }) {
    return reconcileAdjustments(repository, () => applySyncOps(repository, ops, { source }), ops);
  }
  return {
    applyIncomingOps(ops: Parameters<typeof applySyncOps>[1], cursor?: unknown, peer = '') {
      const apply = (source?: { peer: string; deviceId: string }) =>
        applyWithAdjustments(includeEnrollmentFollowers(repository, ops), source);
      if (cursor === undefined) return apply();
      if (!cursor || typeof cursor !== 'object' || !('deviceId' in cursor) || !('indexId' in cursor) || !('seq' in cursor))
        throw Error(t('同步游标异常。'));
      const { deviceId, indexId, seq } = cursor;
      if (typeof deviceId !== 'string' || !deviceId.trim() || typeof indexId !== 'string' || !indexId.trim() ||
          typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) throw Error(t('同步游标异常。'));
      if (!Array.isArray(ops) || ops.some(op => !isValidIncomingSyncOp(op, 'schedule:', 'memory:')))
        throw Error(t('同步数据无效。'));
      // 调整补偿、冲突来源和游标跟随本页提交。文件副本在提交后生成。
      return repository.transaction(() => {
        const sync = repository.sync;
        const result = apply({ peer, deviceId });
        const plan = callRustDomain<{ storedSeq: number; now: number; write: boolean }>('planSyncCursor', {
          deviceId, indexId, seq, hasSeq: true, currentSeq: sync.readSyncOpCursor(deviceId, indexId), now: Date.now(),
        });
        if (!plan.write) throw Error(t('同步游标异常。'));
        sync.writeSyncOpCursor(deviceId, indexId, plan.storedSeq, plan.now);
        const savedSeq = sync.readSyncOpCursor(deviceId, indexId);
        if (!Number.isSafeInteger(savedSeq) || savedSeq < seq) throw Error(t('同步游标异常。'));
        return { ...result, savedSeq };
      });
    },
    replayPending: () => reconcileAdjustments(repository, () => replayPendingSyncOps(repository)),
    exchangeHistory: clearExchange.bind(null, repository),
    chooseRatings: (choice: Parameters<typeof resolveClearRatings>[1]) =>
      resolveClearRatings(repository, choice, replayClearedRatings),
    resolveConflict: resolveSyncConflict.bind(null, repository),
    applyDecisions(decisions: unknown) {
      const result = applySyncDecisions(repository, decisions);
      if (result.applied) {
        const ops = pendingDecisionOps(repository);
        if (ops.length) applyWithAdjustments(ops);
      }
      return result;
    },
    importAnkiExport: importAnkiExport.bind(null, repository),
    importAnkiSource: importAnkiSource.bind(null, repository),
    importMarkdownToSystem: importMarkdownToSystem.bind(null, repository),
    mergeLibraryIntoRepository: mergeLibraryIntoRepository.bind(null, repository),
    async mergeIntoTarget(
      targetDir: string,
      stage: string,
      name: string,
      move: unknown,
      adoptParameters: boolean | undefined,
      refresh: () => Promise<void>,
      batch?: boolean,
    ) {
      const target = new Repository(targetDir);
      try {
        if (move === undefined) return mergeLibraryIntoRepository(target, stage, name, adoptParameters, batch);
        const result = mergeMovedCards(repository, target, stage, name, move, adoptParameters, batch);
        await refresh();
        return result;
      } finally {
        target.close();
      }
    },
    previewExportRemoval: previewExportRemoval.bind(null, repository),
    exportSelectedCardsToDirectory: exportSelectedCardsToDirectory.bind(null, repository),
    // 本地兼容入口可省略凭据，Worker 的文件移动必须同时核对源库和已发布文件。
    removeExportedNodes(cards: string[], folders: string[], move: object, file: { path: string; stamp: string }) {
      if (!move || !file) throw Error(t('无效请求。'));
      return removeExportedNodes(repository, cards, folders, move, file);
    },
    saveImageOcclusion: saveImageOcclusion.bind(null, repository),
    savedOcclusionCards: savedOcclusionCards.bind(null, repository),
    validateOcclusionUndo: validateOcclusionUndo.bind(null, repository),
    undoImageOcclusion: undoImageOcclusion.bind(null, repository),
  };
}
