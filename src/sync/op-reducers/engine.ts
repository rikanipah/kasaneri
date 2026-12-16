/** 增量同步薄事务执行壳：读取局部快照、调用纯决策状态机并在单事务内落库副作用。 */
import { stageUnobservedRating } from './clear-inbox';
import { t } from '../../core/i18n';
import type { Repository } from '../../core/model';
import {
  deleteDiscardedPendingSettings,
  deleteSetting,
  insertPendingOpSetting,
  insertReadingLog,
  insertReviewLog,
  isNodeStudyReady,
  isClearedReplay,
  isPurgedForSync,
  markReadingLogUndone,
  markReviewLogUndone,
  readLatestLocalOp,
  readPendingSyncOps,
  readReadingState,
  readReviewCard,
  rememberDiscardedStudyEvent,
  updateReadingState,
  updateReviewCard,
} from '../store';
import { collectSyncIds, createEventIndexReader } from './event-index-reader';
import { MEMORY_EVENT_PREFIX, systemCardProjection } from './memory-ops';
import { applyMemoryOp } from './memory-ops-apply';
import { applyLeechEffect, collectSyncOps, opRow, syncedReviewColumns } from './op-collector';
import { appendSyncOp, touchSyncOp } from './op-stream';
import {
  isValidIncomingSyncOp,
  pendingSyncOpKey,
  reduceIncomingSyncOp,
  type ParsedFsrsAfterState,
  type SyncApplyResult,
  type SyncConflict,
  type SyncOp,
  type SyncStoreEffect,
} from './pure-op-reducer';
import { applyStudyChange, readSchedule, studyChangePrefix } from './study-changes';
import { missingEnrollment, waitingForDecisions, pendingEnrollments } from './decision-enrollment';
import { replayDelayedEnrollment } from './review-chain';
import { settlePending } from './todo-shift';
import { applyPriorityHistory, priorityPrefix } from './priority-history';

export { applyLeechEffect, collectSyncIds, collectSyncOps, createEventIndexReader, syncedReviewColumns };
export type { SyncApplyResult, SyncConflict, SyncOp };

export function applySyncOps(
  repository: Repository,
  ops: SyncOp[],
  options: { clockToleranceMs?: number } = {},
): SyncApplyResult {
  if (!Array.isArray(ops) || ops.length > 5000) throw Error(t('同步数据无效。'));
  const clockLimit = Date.now() + Math.max(0, Number(options.clockToleranceMs ?? 2 * 60 * 1000));
  let applied = 0,
    skipped = 0,
    deferred = 0;
  const conflicts: SyncConflict[] = [];
  const recordConflict = (op: SyncOp, localAt: number, localState: unknown, reason: SyncConflict['reason']) => {
    const table = op.kind === 'fsrs' ? 'review_log' : 'reading_log';
    const row = readLatestLocalOp(repository, table, op.nodeId, localAt, op.id);
    conflicts.push({
      nodeId: op.nodeId,
      opId: op.id,
      opAt: op.reviewedAt,
      localAt,
      reason,
      incoming: op,
      local: row ? opRow(table, row) : null,
      localState,
    });
  };
  const executeEffect = (effect: SyncStoreEffect) => {
    switch (effect.type) {
      case 'remember_discarded_event':
        rememberDiscardedStudyEvent(repository, effect.opId, effect.nodeId);
        break;
      case 'delete_pending_op':
        deleteSetting(repository, effect.key);
        break;
      case 'defer_pending_op':
        insertPendingOpSetting(repository, effect.key, JSON.stringify(effect.op));
        break;
      case 'raise_schedule_conflict':
        recordConflict(effect.conflict.op, effect.conflict.localAt, effect.conflict.localState, effect.conflict.reason);
        break;
      case 'update_review_card': {
        const cols = syncedReviewColumns(repository, effect.after, effect.reviewedAt, effect.dueAt);
        updateReviewCard(
          repository,
          effect.nodeId,
          effect.afterState,
          cols.stage,
          effect.dueAt,
          cols.dayLearning,
          cols.learningStep,
          effect.algorithmVersion,
          Date.now(),
        );
        break;
      }
      case 'apply_leech_effect':
        applyLeechEffect(repository, effect.op);
        break;
      case 'update_reading_state':
        settlePending(repository, effect.nodeId, effect.lastReadAt);
        updateReadingState(
          repository,
          effect.nodeId,
          effect.dueAt,
          effect.intervalMs,
          effect.reps,
          effect.lastReadAt,
          effect.enabled,
          effect.readingPosition,
        );
        break;
    }
  };

  const fresh: SyncOp[] = [];
  const enrollments = new Map<string, SyncOp>();
  let zonesChanged = false;
  const projection = systemCardProjection(repository);
  repository.transaction(() => {
    const { waiting, rejected, incoming: enrollmentsInBatch } = waitingForDecisions(repository, ops, clockLimit);
    for (const incoming of ops) {
      if (rejected.has(incoming) || !isValidIncomingSyncOp(incoming, studyChangePrefix, MEMORY_EVENT_PREFIX)) {
        skipped++;
        continue;
      }
      const key = pendingSyncOpKey(incoming.id);
      if (incoming.kind === 'memory') {
        const pending = repository.getSetting(key) as SyncOp | null;
        const result = applyMemoryOp(
          repository,
          pending ?? incoming,
          () => {
            zonesChanged = true;
          },
          projection,
        );
        if (result === 'deferred') {
          if (!pending) insertPendingOpSetting(repository, key, JSON.stringify(incoming));
          deferred++;
        } else {
          if (pending) deleteSetting(repository, key);
          if (result === 'applied') applied++;
          else skipped++;
        }
        continue;
      }
      const op = (repository.getSetting(key) as SyncOp | null) ?? incoming;
      if (
        (op.kind === 'fsrs' && repository.getSetting('clearRatingResolved:' + op.id)) ||
        (op.kind !== 'memory' && isClearedReplay(repository, op.nodeId, op.id, op.kind))
      ) {
        skipped++;
        deleteSetting(repository, key);
        continue;
      }
      if (stageUnobservedRating(repository, op)) {
        deleteSetting(repository, key);
        deferred++;
        continue;
      }
      const table = op.kind === 'fsrs' ? 'review_cards' : 'reading_state';
      if (!isNodeStudyReady(repository, table, op.nodeId)) {
        const res = reduceIncomingSyncOp(
          {
            nodeId: op.nodeId,
            ready: false,
            purged: isPurgedForSync(repository, op.nodeId),
            alreadyAppliedLog: false,
            canMarkUndone: false,
            clockLimit,
            reviewState: null,
            readingState: null,
          },
          op,
        );
        for (const effect of res.effects) executeEffect(effect);
        if (res.outcome === 'deferred') deferred++;
        else skipped++;
        continue;
      }
      if (
        op.reviewedAt >= (waiting.get(op.nodeId) ?? Infinity) ||
        missingEnrollment(repository, op, enrollmentsInBatch)
      ) {
        insertPendingOpSetting(repository, key, JSON.stringify(op));
        deferred++;
        continue;
      }
      if (op.id.startsWith(priorityPrefix)) {
        if (applyPriorityHistory(repository, op, clockLimit)) applied++;
        else skipped++;
      } else if (op.kind === 'fsrs') {
        if (
          insertReviewLog(
            repository,
            op.id,
            op.nodeId,
            op.reviewedAt,
            op.rating ?? 1,
            op.algorithmVersion || 'unknown',
            op.beforeState,
            op.afterState,
            op.details,
            op.undoneAt,
          )
        ) {
          appendSyncOp(repository, 'review', op.id);
          fresh.push(op);
        } else if (op.undoneAt != null && markReviewLogUndone(repository, op.id, op.undoneAt)) {
          touchSyncOp(repository, 'review', op.id);
          applied++;
        } else skipped++;
      } else if (op.kind === 'reading') {
        if (
          insertReadingLog(
            repository,
            op.id,
            op.nodeId,
            op.reviewedAt,
            op.action || 'read',
            op.beforeState,
            op.afterState,
            op.undoneAt,
          )
        ) {
          appendSyncOp(repository, 'reading', op.id);
          fresh.push(op);
        } else if (op.undoneAt != null && markReadingLogUndone(repository, op.id, op.undoneAt)) {
          touchSyncOp(repository, 'reading', op.id);
          applied++;
        } else skipped++;
      } else fresh.push(op);
      deleteSetting(repository, key);
    }

    if (projection.flush()) zonesChanged = true;
    fresh.sort((a, b) => a.reviewedAt - b.reviewedAt);
    const byNode = new Map<string, SyncOp[]>();
    for (const op of fresh) {
      const list = byNode.get(op.nodeId) || [];
      list.push(op);
      byNode.set(op.nodeId, list);
    }
    for (const [nodeId, nodeOps] of byNode) {
      for (let start = 0; start < nodeOps.length; ) {
        let end = start + 1;
        while (end < nodeOps.length && nodeOps[end].reviewedAt === nodeOps[start].reviewedAt) end++;
        if (end - start > 1) {
          const group = nodeOps.slice(start, end);
          if (group.every(op => op.kind !== 'schedule')) {
            group.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
            for (let index = 0; index < group.length; index++) nodeOps[start + index] = group[index];
          }
        }
        start = end;
      }
      for (const op of nodeOps) {
        if (op.undoneAt) continue;
        if (op.reviewedAt > clockLimit) {
          skipped++;
          continue;
        }
        if (op.kind === 'schedule') {
          const current = readSchedule(repository, nodeId);
          if (!current) {
            skipped++;
            continue;
          }
          let result;
          try {
            result = repository.transaction(() => applyStudyChange(repository, op, current));
          } catch {
            skipped++;
            continue;
          }
          if ('rejoin' in result && result.rejoin) enrollments.set(nodeId, op);
          if (result.status === 'applied') applied++;
          else if (result.status === 'conflict') {
            conflicts.push({
              nodeId,
              opId: op.id,
              opAt: op.reviewedAt,
              localAt: result.local.reviewedAt,
              reason: 'diverged',
              incoming: op,
              local: result.local,
              localState: current,
            });
          } else skipped++;
          continue;
        }
        const card = op.kind === 'fsrs' ? readReviewCard(repository, nodeId) : null;
        const reading = op.kind === 'reading' ? readReadingState(repository, nodeId) : null;
        if ((op.kind === 'fsrs' && !card) || (op.kind === 'reading' && !reading)) continue;
        const currentFsrs = card ? (JSON.parse(String(card.state)) as ParsedFsrsAfterState) : null;
        const res = reduceIncomingSyncOp(
          {
            nodeId,
            ready: true,
            purged: false,
            alreadyAppliedLog: false,
            canMarkUndone: false,
            clockLimit,
            reviewState: currentFsrs
              ? {
                  lastReviewAt: currentFsrs.lastReviewAt ? new Date(currentFsrs.lastReviewAt).getTime() : 0,
                  rawState: currentFsrs,
                }
              : null,
            readingState: reading ? { last_read_at: Number(reading.last_read_at || 0), rawState: reading } : null,
          },
          op,
        );
        for (const effect of res.effects) executeEffect(effect);
        if (res.outcome === 'applied') applied++;
        else if (res.outcome === 'skipped') skipped++;
      }
    }
    for (const conflict of conflicts) repository.sync.rememberScheduleConflict(conflict);
    // 102 的第二条冲突刚刚持久化。仅处理本批新入站的加入事件，先核对全部原件再归档。
    for (const op of enrollments.values()) {
      const restored = replayDelayedEnrollment(repository, op);
      if (!restored) continue;
      for (let i = conflicts.length - 1; i >= 0; i--) {
        const c = conflicts[i];
        if (c.nodeId === op.nodeId && restored.some(r => r.incoming.id === c.opId && r.local.id === c.local?.id)) {
          conflicts.splice(i, 1);
          applied++;
        }
      }
    }
  });
  return { applied, skipped, deferred, conflicts, ...(zonesChanged ? { zonesChanged: true } : {}) };
}

export function pendingDecisionOps(repository: Repository) {
  const nodes = new Set(pendingEnrollments(repository).map(op => op.nodeId));
  if (!nodes.size) return [];
  return readPendingSyncOps(repository)
    .map(row => JSON.parse(row.value) as SyncOp)
    .filter(op => op.kind !== 'memory' && nodes.has(op.nodeId));
}

export function replayPendingSyncOps(repository: Repository, options?: { clockToleranceMs?: number }): SyncApplyResult {
  repository.transaction(() => {
    const discarded = deleteDiscardedPendingSettings(repository);
    for (const row of discarded) rememberDiscardedStudyEvent(repository, String(row.id), String(row.node_id));
  });
  const rows = readPendingSyncOps(repository);
  return applySyncOps(
    repository,
    rows.map(row => JSON.parse(String(row.value))),
    options,
  );
}
