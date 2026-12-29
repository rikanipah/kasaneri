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
  fillMissingAnkiTraining,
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

type PendingKey = ReturnType<typeof pendingSyncOpKey>;

// 每批只绑定一次。规约执行器不持有连接、任意配置写入或自由 SQL 入口。
function batchAccess(db: Repository, source?: { peer: string; deviceId: string }) {
  return {
    transaction: <T>(run: () => T) => db.transaction(run),
    pending: (key: PendingKey) => db.getSetting(key),
    ratingResolved: (id: string) => db.getSetting('clearRatingResolved:' + id),
    deleteSetting: (key: PendingKey) => deleteSetting(db, key),
    insertPendingOpSetting: (key: PendingKey, value: string) => insertPendingOpSetting(db, key, value),
    rememberScheduleConflict: (conflict: SyncConflict) => db.sync.rememberScheduleConflict(conflict, source?.peer, undefined, source?.deviceId),
    appendSyncOp: appendSyncOp.bind(null, db),
    applyLeechEffect: applyLeechEffect.bind(null, db),
    applyMemoryOp: applyMemoryOp.bind(null, db),
    applyPriorityHistory: applyPriorityHistory.bind(null, db),
    applyStudyChange: applyStudyChange.bind(null, db),
    insertReadingLog: insertReadingLog.bind(null, db),
    insertReviewLog: insertReviewLog.bind(null, db),
    fillMissingAnkiTraining: fillMissingAnkiTraining.bind(null, db),
    isClearedReplay: isClearedReplay.bind(null, db),
    isNodeStudyReady: isNodeStudyReady.bind(null, db),
    isPurgedForSync: isPurgedForSync.bind(null, db),
    markReadingLogUndone: markReadingLogUndone.bind(null, db),
    markReviewLogUndone: markReviewLogUndone.bind(null, db),
    missingEnrollment: missingEnrollment.bind(null, db),
    readLatestLocalOp: readLatestLocalOp.bind(null, db),
    readReadingState: readReadingState.bind(null, db),
    readReviewCard: readReviewCard.bind(null, db),
    readSchedule: readSchedule.bind(null, db),
    rememberDiscardedStudyEvent: rememberDiscardedStudyEvent.bind(null, db),
    replayDelayedEnrollment: replayDelayedEnrollment.bind(null, db),
    settlePending: settlePending.bind(null, db),
    stageUnobservedRating: stageUnobservedRating.bind(null, db),
    syncedReviewColumns: syncedReviewColumns.bind(null, db),
    systemCardProjection: systemCardProjection.bind(null, db),
    touchSyncOp: touchSyncOp.bind(null, db),
    updateReadingState: updateReadingState.bind(null, db),
    updateReviewCard: updateReviewCard.bind(null, db),
    waitingForDecisions: waitingForDecisions.bind(null, db),
  };
}

export type BatchAccess = ReturnType<typeof batchAccess>;

export function applySyncOps(db: Repository, ops: SyncOp[], options?: { clockToleranceMs?: number; source?: { peer: string; deviceId: string } }): SyncApplyResult {
  return applyBatch(batchAccess(db, options?.source), ops, options);
}

function applyBatch(access: BatchAccess, ops: SyncOp[], options: { clockToleranceMs?: number } = {}): SyncApplyResult {
  if (!Array.isArray(ops) || ops.length > 5000) throw Error(t('同步数据无效。'));
  const clockLimit = Date.now() + Math.max(0, Number(options.clockToleranceMs ?? 2 * 60 * 1000));
  let applied = 0,
    skipped = 0,
    deferred = 0;
  const conflicts: SyncConflict[] = [];
  const recordConflict = (op: SyncOp, localAt: number, localState: unknown, reason: SyncConflict['reason']) => {
    const table = op.kind === 'fsrs' ? 'review_log' : 'reading_log';
    const row = access.readLatestLocalOp(table, op.nodeId, localAt, op.id);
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
        access.rememberDiscardedStudyEvent(effect.opId, effect.nodeId);
        break;
      case 'delete_pending_op':
        access.deleteSetting(effect.key);
        break;
      case 'defer_pending_op':
        access.insertPendingOpSetting(effect.key, JSON.stringify(effect.op));
        break;
      case 'raise_schedule_conflict':
        recordConflict(effect.conflict.op, effect.conflict.localAt, effect.conflict.localState, effect.conflict.reason);
        break;
      case 'update_review_card': {
        const cols = access.syncedReviewColumns(effect.after, effect.reviewedAt, effect.dueAt);
        access.updateReviewCard(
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
        access.applyLeechEffect(effect.op);
        break;
      case 'update_reading_state':
        access.settlePending(effect.nodeId, effect.lastReadAt);
        access.updateReadingState(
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
  const projection = access.systemCardProjection();
  access.transaction(() => {
    const { waiting, rejected, incoming: enrollmentsInBatch } = access.waitingForDecisions(ops, clockLimit);
    for (const incoming of ops) {
      if (rejected.has(incoming) || !isValidIncomingSyncOp(incoming, studyChangePrefix, MEMORY_EVENT_PREFIX)) {
        skipped++;
        continue;
      }
      const key = pendingSyncOpKey(incoming.id);
      if (incoming.kind === 'memory') {
        const pending = access.pending(key) as SyncOp | null;
        const result = access.applyMemoryOp(
          pending ?? incoming,
          () => {
            zonesChanged = true;
          },
          projection,
        );
        if (result === 'deferred') {
          if (!pending) access.insertPendingOpSetting(key, JSON.stringify(incoming));
          deferred++;
        } else {
          if (pending) access.deleteSetting(key);
          if (result === 'applied') applied++;
          else skipped++;
        }
        continue;
      }
      const op = (access.pending(key) as SyncOp | null) ?? incoming;
      if (
        (op.kind === 'fsrs' && access.ratingResolved(op.id)) ||
        (op.kind !== 'memory' && access.isClearedReplay(op.nodeId, op.id, op.kind))
      ) {
        skipped++;
        access.deleteSetting(key);
        continue;
      }
      if (access.stageUnobservedRating(op)) {
        access.deleteSetting(key);
        deferred++;
        continue;
      }
      const table = op.kind === 'fsrs' ? 'review_cards' : 'reading_state';
      if (!access.isNodeStudyReady(table, op.nodeId)) {
        const res = reduceIncomingSyncOp(
          {
            nodeId: op.nodeId,
            ready: false,
            purged: access.isPurgedForSync(op.nodeId),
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
      if (op.reviewedAt >= (waiting.get(op.nodeId) ?? Infinity) || access.missingEnrollment(op, enrollmentsInBatch)) {
        access.insertPendingOpSetting(key, JSON.stringify(op));
        deferred++;
        continue;
      }
      if (op.id.startsWith(priorityPrefix)) {
        if (access.applyPriorityHistory(op, clockLimit)) applied++;
        else skipped++;
      } else if (op.kind === 'fsrs') {
        if (
          access.insertReviewLog(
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
          access.appendSyncOp('review', op.id);
          fresh.push(op);
        } else if (
          op.undoneAt != null ? access.markReviewLogUndone(op.id, op.undoneAt) : access.fillMissingAnkiTraining(op)
        ) {
          access.touchSyncOp('review', op.id);
          applied++;
        } else skipped++;
      } else if (op.kind === 'reading') {
        if (
          access.insertReadingLog(
            op.id,
            op.nodeId,
            op.reviewedAt,
            op.action || 'read',
            op.beforeState,
            op.afterState,
            op.undoneAt,
          )
        ) {
          access.appendSyncOp('reading', op.id);
          fresh.push(op);
        } else if (op.undoneAt != null && access.markReadingLogUndone(op.id, op.undoneAt)) {
          access.touchSyncOp('reading', op.id);
          applied++;
        } else skipped++;
      } else fresh.push(op);
      access.deleteSetting(key);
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
          const current = access.readSchedule(nodeId);
          if (!current) {
            skipped++;
            continue;
          }
          let result;
          try {
            result = access.transaction(() => access.applyStudyChange(op, current));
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
        const card = op.kind === 'fsrs' ? access.readReviewCard(nodeId) : null;
        const reading = op.kind === 'reading' ? access.readReadingState(nodeId) : null;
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
    for (const conflict of conflicts) access.rememberScheduleConflict(conflict);
    // 102 的第二条冲突刚刚持久化。仅处理本批新入站的加入事件，先核对全部原件再归档。
    for (const op of enrollments.values()) {
      const restored = access.replayDelayedEnrollment(op);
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

export function pendingDecisionOps(
  repository: Parameters<typeof pendingEnrollments>[0] & Parameters<typeof readPendingSyncOps>[0],
) {
  const nodes = new Set(pendingEnrollments(repository).map(op => op.nodeId));
  if (!nodes.size) return [];
  return readPendingSyncOps(repository)
    .map(row => JSON.parse(row.value) as SyncOp)
    .filter(op => op.kind !== 'memory' && nodes.has(op.nodeId));
}

function replayAccess(db: Repository) {
  return {
    transaction: <T>(run: () => T) => db.transaction(run),
    discarded: deleteDiscardedPendingSettings.bind(null, db),
    remember: rememberDiscardedStudyEvent.bind(null, db),
    pending: readPendingSyncOps.bind(null, db),
    apply: applySyncOps.bind(null, db),
  };
}

export type ReplayAccess = ReturnType<typeof replayAccess>;

export function replayPendingSyncOps(db: Repository, options?: { clockToleranceMs?: number }): SyncApplyResult {
  return replay(replayAccess(db), options);
}

function replay(access: ReplayAccess, options?: { clockToleranceMs?: number }): SyncApplyResult {
  access.transaction(() => {
    for (const row of access.discarded()) access.remember(String(row.id), String(row.node_id));
  });
  return access.apply(
    access.pending().map(row => JSON.parse(String(row.value))),
    options,
  );
}
