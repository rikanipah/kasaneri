/** 增量同步操作收集、排程列计算与顽固卡标签副作用应用。 */
import {
  type EventRowsReader,
  readReadingLogRows,
  readReviewLogRows,
  readStudyChangeRows,
  setNodeTag,
  setReadingStateEnabled,
  setReviewCardEnabled,
  updateReadingProgress,
} from '../store';
import { MEMORY_EVENT_PREFIX, memoryEventOps } from './memory-ops';
import { prioritySession, priorityPrefix } from './priority-history';
import { parseLeechEffect, type ParsedFsrsAfterState, type SyncOp } from './pure-op-reducer';
import { studyChangeFromRow, studyChangePrefix, studyChangeSession, syncedDayLearning } from './study-changes';

export interface SyncLogRow {
  event_id?: unknown;
  node_id?: unknown;
  reviewed_at?: unknown;
  rating?: unknown;
  action?: unknown;
  algorithm_version?: unknown;
  before_state?: unknown;
  after_state?: unknown;
  details?: unknown;
  undone_at?: unknown;
}

export function opRow(table: 'review_log' | 'reading_log', row: SyncLogRow): SyncOp {
  return {
    id: String(row.event_id),
    kind: table === 'review_log' ? 'fsrs' : 'reading',
    nodeId: String(row.node_id),
    reviewedAt: Number(row.reviewed_at),
    rating: row.rating === null || row.rating === undefined ? null : Number(row.rating),
    action: row.action ? String(row.action) : null,
    algorithmVersion: row.algorithm_version ? String(row.algorithm_version) : null,
    beforeState: String(row.before_state || 'null'),
    afterState: String(row.after_state || 'null'),
    details: String(row.details || '{}'),
    undoneAt: row.undone_at ? Number(row.undone_at) : null,
  };
}

export function collectSyncOps(repository: EventRowsReader, ids: string[]): SyncOp[] {
  const result: SyncOp[] = [];
  if (!ids.length) return result;
  const unique = [...new Set(ids.map(String))].slice(0, 5000);
  const payload = JSON.stringify(unique);
  for (const row of readReviewLogRows(repository, payload)) result.push(opRow('review_log', row));
  for (const row of readReadingLogRows(repository, payload)) result.push(opRow('reading_log', row));
  const scheduleIds = unique.filter(id => id.startsWith(studyChangePrefix));
  if (scheduleIds.length)
    result.push(...readStudyChangeRows(repository, studyChangeSession, scheduleIds).map(studyChangeFromRow));
  const priorityIds = scheduleIds.filter(id => id.startsWith(priorityPrefix));
  if (priorityIds.length)
    result.push(...readStudyChangeRows(repository, prioritySession, priorityIds).map(studyChangeFromRow));
  const memoryIds = unique.filter(id => id.startsWith(MEMORY_EVENT_PREFIX));
  if (memoryIds.length) result.push(...memoryEventOps(repository, memoryIds));
  const order = new Map(unique.map((id, index) => [id, index]));
  return result.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}

export function syncedReviewColumns(
  repository: Parameters<typeof syncedDayLearning>[0],
  after: ParsedFsrsAfterState,
  referenceNow: number,
  dueAt: number,
) {
  const stage = Number(after?.state ?? 0);
  const learningStep = Math.max(0, Math.floor(Number(after?.learningStep ?? 0))) || 0;
  const dayLearning = syncedDayLearning(repository, stage, after, referenceNow, dueAt);
  return { stage, learningStep, dayLearning };
}

export function applyLeechEffect(
  repository: Parameters<typeof setNodeTag>[0] &
    Parameters<typeof setReviewCardEnabled>[0] &
    Parameters<typeof setReadingStateEnabled>[0] &
    Parameters<typeof updateReadingProgress>[0],
  op: SyncOp,
  side: 'previous' | 'after' = 'after',
): void {
  const parsed = parseLeechEffect(op, side);
  if (!parsed) return;
  const { value, toggleChanged } = parsed;
  setNodeTag(repository, op.nodeId, 'leech', value.tag);
  if (!toggleChanged) return;
  setReviewCardEnabled(repository, op.nodeId, value.reviewEnabled);
  setReadingStateEnabled(repository, op.nodeId, value.pushEnabled, value.pushDueAt);
  if (
    typeof value.pushIntervalMs === 'number' &&
    Number.isFinite(value.pushIntervalMs) &&
    value.pushIntervalMs >= 0 &&
    typeof value.pushReps === 'number' &&
    Number.isInteger(value.pushReps) &&
    value.pushReps >= 0 &&
    (value.pushLastReadAt === null ||
      (typeof value.pushLastReadAt === 'number' && Number.isFinite(value.pushLastReadAt)))
  ) {
    updateReadingProgress(repository, op.nodeId, value.pushIntervalMs, value.pushReps, value.pushLastReadAt ?? null);
  }
}
