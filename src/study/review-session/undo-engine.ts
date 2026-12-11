/** 定位可撤销操作，并恢复排程及联动卡片状态。 */
import { t } from '../../core/i18n';
import type { AgainChildCandidate, AgainChildSelection, Material, StudySnapshot } from '../../core/model';
import type { Repository } from '../../data/database';
import { touchSyncOp } from '../../sync/op-reducers';
import { readSchedule, recordStudyChange, sameSchedule, type Schedule, writeSchedule } from '../../sync/op-reducers';
import type { BuryChange } from '../lifecycle';
import {
  clearCardBuriedUntil,
  getReviewDueAt,
  getScheduleTableRow,
  getUndoableStudyOperation,
  pauseReviewAndEnableReading,
  queryAgainCandidates,
  queryChildStudyOperations,
  restoreOperationRows,
  unburyReviewCardOnUndo,
} from '../store';

export type StudyRow = { [key: string]: unknown };

export const againChildBatch = 'again-children:';

export function findUndoableOperation(repository: Repository, requestedId: string): StudyRow | undefined {
  return getUndoableStudyOperation(repository, requestedId, againChildBatch);
}

export function childOperations(repository: Repository, eventId: string): StudyRow[] {
  return queryChildStudyOperations(repository, againChildBatch + eventId);
}

export function restoreOperation(repository: Repository, event: StudyRow, now: number): void {
  const node = repository.getNode(String(event.node_id));
  if (!node) throw Error(t('这张卡片已删除。'));
  const fsrs = event.kind === 'fsrs';
  const table = fsrs ? 'review_cards' : 'reading_state';
  const before = JSON.parse(String(event.before_state)),
    after = JSON.parse(String(event.after_state));
  const current = getScheduleTableRow(repository, table, node.id);
  if (
    !current ||
    node.kind === 'folder' ||
    (fsrs && node.kind !== 'cloze') ||
    (!fsrs && node.kind === 'cloze' && getScheduleTableRow(repository, 'review_cards', node.id)?.enabled)
  )
    throw Error(t('卡片类型或推送方式已改变，无法撤销此次复习。'));
  if (event.kind === 'fsrs' && after._push) {
    const push = getScheduleTableRow(repository, 'reading_state', node.id);

    if (!push || Object.keys(after._push).some(key => key !== 'revision' && push[key] !== after._push[key]))
      throw Error(t('推送状态之后已改变，无法撤销此次复习。'));
  }
  const keys =
    event.kind === 'fsrs'
      ? ['state', 'due_at', 'enabled', 'stage']
      : ['due_at', 'interval_ms', 'reps', 'last_read_at', 'enabled'];
  if (keys.some(key => current[key] !== after[key])) throw Error(t('这张卡片之后又修改了排程，无法撤销。'));
  const previousSchedule = readSchedule(repository, node.id)!;
  const undoneLog = restoreOperationRows(repository, {
    fsrs,
    nodeId: node.id,
    eventId: String(event.event_id),
    now,
    clearLeech: event.kind === 'fsrs' && before._leech !== undefined && !before._leech,
    restorePush: event.kind === 'fsrs' && before._leech !== undefined ? before._push : undefined,
    before,
  });

  const buried = (before as { _buried?: Array<{ id: string; dueAt: number; buriedAt: number }> })._buried;
  if (fsrs && buried?.length)
    for (const entry of buried) {
      const dueAt = getReviewDueAt(repository, entry.id);
      if (dueAt !== entry.buriedAt) continue;
      const previousSchedule = readSchedule(repository, entry.id);
      unburyReviewCardOnUndo(repository, entry.id, entry.dueAt, now);
      const restored = readSchedule(repository, entry.id);
      if (previousSchedule && restored)
        recordStudyChange(repository, entry.id, now, previousSchedule, restored, {
          id: 'unbury-' + String(event.event_id) + '-' + entry.id,
          kind: 'fsrs',
          at: now,
        });
    }
  if (undoneLog) touchSyncOp(repository, fsrs ? 'review' : 'reading', String(event.event_id));
  recordStudyChange(repository, node.id, now, previousSchedule, readSchedule(repository, node.id)!, {
    id: String(event.event_id),
    kind: fsrs ? 'fsrs' : 'reading',
    at: now,
  });
}

export function runUndoPause(
  repository: Repository,
  now: () => number,
  change: { id: string; before: Schedule; after: Schedule },
): boolean {
  let stale = false;
  repository.transaction(() => {
    const current = readSchedule(repository, change.id);
    if (!current) return;
    if (sameSchedule(current, change.after)) {
      writeSchedule(repository, change.id, change.before);
      recordStudyChange(repository, change.id, now(), current, change.before);
      return;
    }
    stale = true;
    const at = now();
    pauseReviewAndEnableReading(repository, change.id);
    const after = readSchedule(repository, change.id);
    if (current && after) recordStudyChange(repository, change.id, at, current, after);
  });
  return stale;
}

export function runUndoBury(repository: Repository, now: () => number, { id, before, after }: BuryChange): void {
  repository.transaction(() => {
    const current = readSchedule(repository, id);
    if (
      !repository.getNode(id) ||
      !current ||
      !sameSchedule(current, after) ||
      current.reading.due_at !== after.reading.due_at ||
      current.review?.due_at !== after.review?.due_at
    )
      throw Error(t('卡片的排程已变化，无法撤销。'));
    writeSchedule(repository, id, before);
    clearCardBuriedUntil(repository, id);
    recordStudyChange(repository, id, now(), current, before);
  });
}

export function listAgainCandidates(repository: Repository, prereqIds: string[]): AgainChildCandidate[] {
  if (!prereqIds.length) return [];
  return queryAgainCandidates(repository, prereqIds);
}

export function resolveCheckedAgainChildren(
  repository: Repository,
  prereqIds: string[],
  selection: AgainChildSelection[],
  stateRow: (node: Material) => StudyRow | undefined,
): Array<{ node: Material; before: StudyRow }> {
  if (!selection.length) return [];
  const candidates = new Map(listAgainCandidates(repository, prereqIds).map(card => [card.id, card]));
  return selection.map(entry => {
    const candidate = entry && candidates.get(entry.id);
    if (!candidate || candidate.revision !== entry.revision)
      throw Error(t('所选子卡的关系或复习状态已变化，请重新选择。'));
    candidates.delete(candidate.id);
    const node = repository.getNode(candidate.id)!;
    return { node, before: stateRow(node)! };
  });
}

export interface UndoSessionTarget {
  getSession(): { id: string; history: string[] } | null;
  applyUndo(event: StudyRow, sessionId?: string): StudySnapshot | null;
}

export function dispatchStudyUndo(
  repository: Repository,
  now: () => number,
  review: UndoSessionTarget,
  reading: {
    getSession(): { id: string; history: string[] } | null;
    applyUndo(eventId: string, nodeId: string, eventSessionId: string, restore: () => void): StudySnapshot | null;
  },
  selected: { getSession(): { id: string; history: string[] } | null } | undefined,
  requestedId?: string,
  sessionId?: string,
): StudySnapshot | null {
  if (!requestedId && !selected?.getSession()) throw Error(t('当前没有进入复习。'));
  const requested = requestedId ?? selected!.getSession()!.history.at(-1);
  if (!requested) throw Error(t('没有可撤销的复习。'));
  const event = findUndoableOperation(repository, requested);
  if (!event) throw Error(t('没有可撤销的复习。'));
  if (sessionId && event.session_id !== sessionId) throw Error(t('复习会话已改变。'));
  if (event.kind === 'fsrs') return review.applyUndo(event, sessionId);
  return reading.applyUndo(String(event.event_id), String(event.node_id), String(event.session_id), () => {
    restoreOperation(repository, event, now());
  });
}
