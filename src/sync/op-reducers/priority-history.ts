/** 手调优先度只交换操作身份及撤销事实，实际值和到期仍归正文版本处理。 */
import { createHash } from 'node:crypto';
import type { Repository } from '../../core/model';
import { t } from '../../core/i18n';
import { insertStudyOperation, markStudyOperationUndone, readStudyChangeRows } from '../store';
import { appendSyncOp } from './op-stream';
import type { SyncOp } from './pure-op-reducer';

export const prioritySession = 'sync-priority-v1';
export const priorityPrefix = 'schedule:priority:';

function identity(nodeId: string, historyId: string, undo: boolean) {
  const key = createHash('sha256')
    .update(JSON.stringify([nodeId, historyId]))
    .digest('base64url');
  return priorityPrefix + (undo ? 'undo:' : 'set:') + key;
}

function details(historyId: string, undo: boolean) {
  return JSON.stringify({ action: undo ? 'priorityUndo' : 'priority', historyId });
}

type PriorityHistoryAccess = Parameters<typeof readStudyChangeRows>[0] &
  Parameters<typeof insertStudyOperation>[0] &
  Parameters<typeof appendSyncOp>[0] &
  Parameters<typeof markStudyOperationUndone>[0];

function store(
  db: PriorityHistoryAccess,
  nodeId: string,
  at: number,
  historyId: string,
  undo: boolean,
  local: boolean,
) {
  const id = identity(nodeId, historyId, undo);
  const original = identity(nodeId, historyId, false);
  const reverse = identity(nodeId, historyId, true);
  const [other] = readStudyChangeRows(db, prioritySession, [undo ? original : reverse]);
  // 旧库只有本机历史的操作不补发孤立撤销。远端不能代替本机使用私有撤销权限。
  if (undo && (local ? !other : other && JSON.parse(other.after_state).priorityOrigin)) return false;
  const projection = undo
    ? { compensation: true }
    : local
      ? { priorityOrigin: historyId, compensation: true }
      : { historyId, operation: 'priority' };
  const payload = JSON.stringify({ schedule: '{}', details: details(historyId, undo), ...projection });
  if (!insertStudyOperation(db, id, prioritySession, nodeId, at, '{}', payload)) return false;
  appendSyncOp(db, 'study', id);
  if (other) markStudyOperationUndone(db, original, nodeId, undo ? at : other.reviewed_at);
  return true;
}

export function recordPriorityHistory(
  db: PriorityHistoryAccess,
  nodeId: string,
  at: number,
  historyId: string,
  undo: boolean,
) {
  if (!store(db, nodeId, at, historyId, undo, true) && !undo) throw Error(t('卡片的排程已变化，无法撤销。'));
}

export function applyPriorityHistory(
  db: PriorityHistoryAccess & Pick<Repository, 'ascendingTodoPriority'>,
  op: SyncOp,
  clockLimit: number,
) {
  if (
    !db.ascendingTodoPriority ||
    op.kind !== 'schedule' ||
    !Number.isSafeInteger(op.reviewedAt) ||
    op.reviewedAt <= 0 ||
    op.reviewedAt > clockLimit ||
    op.beforeState !== '{}' ||
    op.afterState !== '{}' ||
    op.undoneAt !== null ||
    op.rating !== null ||
    op.algorithmVersion !== null ||
    typeof op.details !== 'string' ||
    op.details.length > 1024 ||
    (op.action !== 'priority' && op.action !== 'priorityUndo')
  )
    return false;
  const undo = op.action === 'priorityUndo';
  let historyId: unknown;
  try {
    historyId = JSON.parse(op.details)?.historyId;
  } catch {
    return false;
  }
  if (
    typeof historyId !== 'string' ||
    !historyId.trim() ||
    historyId.length > 128 ||
    details(historyId, undo) !== op.details ||
    identity(op.nodeId, historyId, undo) !== op.id
  )
    return false;
  return store(db, op.nodeId, op.reviewedAt, historyId, undo, false);
}
