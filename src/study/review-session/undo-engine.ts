/** 定位可撤销操作，并恢复排程及联动卡片状态。 */
import { t } from '../../core/i18n';
import { isDeepStrictEqual } from 'node:util';
import type { AgainChildCandidate, AgainChildSelection, Material, StudySnapshot } from '../../core/model';
import type { Repository } from '../../core/model';
import { takeTodoSnapshot, touchSyncOp } from '../../sync/op-reducers';
import { assertOperationAfterClear } from '../../sync/store';
import { assertScheduleUndo, recordScheduleUndo } from '../../sync/op-reducers';
import { readSchedule, recordStudyChange, sameSchedule, type Schedule, writeSchedule } from '../../sync/op-reducers';
import type { BuryChange } from '../lifecycle';
import {
  clearCardBuriedUntil,
  getReviewBurialForUndo,
  getScheduleTableRow,
  getUndoableStudyOperation,
  hasHoldTag,
  currentHoldEntry,
  setNodeTagFlag,
  pauseReviewAndEnableReading,
  queryAgainCandidates,
  queryChildStudyOperations,
  readingEventSource,
  restoreOperationRows,
  type ScheduleTableRow,
  type StudyOperationRow,
  type UndoOperationSnapshot,
  unburyReviewCardKeepDueOnUndo,
  unburyReviewCardOnUndo,
} from '../store';

export type StudyRow = ScheduleTableRow & {
  _buried?: Array<{ id: string; dueAt: number; buriedAt: number; revision?: number }>;
};

function scheduleKeysDiffer(
  current: ScheduleTableRow | UndoOperationSnapshot,
  expected: UndoOperationSnapshot,
  keys: ReadonlyArray<keyof UndoOperationSnapshot>,
): boolean {
  return keys.some(key => current[key as keyof typeof current] !== expected[key]);
}

export const againChildBatch = 'again-children:';

export function findUndoableOperation(
  repository: Parameters<typeof getUndoableStudyOperation>[0],
  requestedId: string,
): StudyOperationRow | undefined {
  return getUndoableStudyOperation(repository, requestedId, againChildBatch);
}

export function childOperations(
  repository: Parameters<typeof queryChildStudyOperations>[0],
  eventId: string,
): StudyOperationRow[] {
  return queryChildStudyOperations(repository, againChildBatch + eventId);
}

export function restoreOperation(repository: Repository, event: StudyOperationRow, now: number): void {
  const node = repository.getNode(String(event.node_id));
  if (!node) throw Error(t('这张卡片已删除。'));
  // 已完成和留存的两队列开关都为零，不能只比对开关后恢复旧评价。
  const before = JSON.parse(String(event.before_state)) as UndoOperationSnapshot;
  const later = event.kind === 'reading' ? before._later : undefined;
  if (hasHoldTag(repository, node.id)) {
    if (!later?.holdEvent || currentHoldEntry(repository, node.id)?.event_id !== later.holdEvent)
      throw Error(t('处于留存判断的卡片不提供此操作。'));
  } else if (later?.holdEvent) throw Error(t('卡片的排程已变化，无法撤销。'));
  // 清除不可逆：按操作事件身份判定——清除会删除该卡全部操作记录，事件记录仍在即说明
  // 该操作产生于最近一次清除之后，可以撤销；记录缺失则是清除之前的旧操作，一律拒绝。
  assertOperationAfterClear(repository, node.id, String(event.event_id));
  const fsrs = event.kind === 'fsrs';
  const table = fsrs ? 'review_cards' : 'reading_state';
  const after = JSON.parse(String(event.after_state)) as UndoOperationSnapshot;
  const current = getScheduleTableRow(repository, table, node.id);
  if (
    !current ||
    node.kind === 'folder' ||
    (fsrs && node.kind !== 'cloze') ||
    (!fsrs && node.kind === 'cloze' && getScheduleTableRow(repository, 'review_cards', node.id)?.enabled)
  )
    throw Error(t('卡片类型或推送方式已改变，无法撤销此次复习。'));
  if (
    !fsrs &&
    after._pendingGrade !== undefined &&
    !isDeepStrictEqual(repository.getSetting('readingPendingGrade:' + node.id) ?? null, after._pendingGrade)
  )
    throw Error(t('推送状态之后已改变，无法撤销此次复习。'));
  if (event.kind === 'fsrs' && after._push) {
    if (
      before._pauseOrigin &&
      !isDeepStrictEqual(repository.getSetting('todoOrigin:' + node.id), before._pauseOrigin.after)
    )
      throw Error(t('推送状态之后已改变，无法撤销此次复习。'));
    const push = getScheduleTableRow(repository, 'reading_state', node.id);
    const pushKeys: Array<keyof NonNullable<UndoOperationSnapshot['_push']>> = [
      'enabled',
      'due_at',
      'interval_ms',
      'reps',
      'last_read_at',
    ];
    if (!push || pushKeys.some(key => push[key] !== after._push![key]))
      throw Error(t('推送状态之后已改变，无法撤销此次复习。'));
  }
  const keys: Array<keyof UndoOperationSnapshot> =
    event.kind === 'fsrs'
      ? ['state', 'due_at', 'enabled', 'stage']
      : ['due_at', 'interval_ms', 'reps', 'last_read_at', 'enabled'];
  if (scheduleKeysDiffer(current, after, keys)) throw Error(t('这张卡片之后又修改了排程，无法撤销。'));
  const previousSchedule = readSchedule(repository, node.id)!;
  const todoBefore =
    repository.ascendingTodoPriority && !fsrs && before._pendingGrade
      ? takeTodoSnapshot(repository, node.id)
      : undefined;
  if (later?.holdEvent) setNodeTagFlag(repository, node.id, 'hold', false);
  if (later?.added) setNodeTagFlag(repository, node.id, 'later', false);
  const undoneLog = restoreOperationRows(repository, {
    fsrs,
    nodeId: node.id,
    eventId: String(event.event_id),
    now,
    clearLeech: event.kind === 'fsrs' && before._leech !== undefined && !before._leech,
    restorePush: event.kind === 'fsrs' && before._leech !== undefined ? before._push : undefined,
    before,
  });

  const buried: StudyRow['_buried'] = before._buried;
  if (fsrs && buried?.length)
    for (const entry of buried) {
      const parent = getReviewBurialForUndo(repository, entry.id);
      if (!parent || parent.buried_until !== entry.buriedAt) continue;
      // 记录的是搁置前的版本，搁置写入一次。同日解除后再搁置的截止时间相同，但已属于后续操作。
      if (entry.revision !== undefined && parent.revision !== entry.revision + 1) continue;
      const dueAt = parent.due_at;
      const previousSchedule = readSchedule(repository, entry.id);
      if (dueAt === entry.dueAt && dueAt !== entry.buriedAt) {
        // 新版搁置不改原到期日：仅撤销搁置限制本身，排程保持原值。
        unburyReviewCardKeepDueOnUndo(repository, entry.id, now);
      } else if (dueAt === entry.buriedAt) {
        // 兼容旧快照：旧版搁置曾把 due_at 一并改写到搁置截止。
        unburyReviewCardOnUndo(repository, entry.id, entry.dueAt, now);
      } else continue;
      const restored = readSchedule(repository, entry.id);
      if (previousSchedule && restored)
        recordStudyChange(repository, entry.id, now, previousSchedule, restored, {
          id: 'unbury-' + String(event.event_id) + '-' + entry.id,
          kind: 'fsrs',
          at: now,
        });
    }
  if (undoneLog) touchSyncOp(repository, fsrs ? 'review' : 'reading', String(event.event_id));
  recordStudyChange(
    repository,
    node.id,
    now,
    previousSchedule,
    readSchedule(repository, node.id)!,
    {
      id: String(event.event_id),
      kind: fsrs ? 'fsrs' : 'reading',
      at: now,
    },
    undefined,
    todoBefore ? { todoBefore } : undefined,
  );
}

export function runUndoPause(
  repository: Repository,
  now: () => number,
  change: { id: string; before: Schedule; after: Schedule; eventId?: string },
): boolean {
  let stale = false;
  repository.transaction(() => {
    // 清除不可逆：只有产生于清除之后的暂停操作可以回退，旧请求不得把已清除的旧状态写回。
    assertScheduleUndo(repository, change.id, change.eventId, change.before, change.after);
    const current = readSchedule(repository, change.id);
    if (!current) return;
    if (sameSchedule(current, change.after)) {
      writeSchedule(repository, change.id, change.before);
      recordScheduleUndo(repository, change.id, now(), current, change.before, change.eventId);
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

export function runUndoBury(
  repository: Repository,
  now: () => number,
  { id, before, after, eventId }: BuryChange,
): void {
  repository.transaction(() => {
    const current = readSchedule(repository, id);
    // 清除不可逆：只有产生于清除之后的搁置操作可以回退。
    assertScheduleUndo(repository, id, eventId, before, after);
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
    recordScheduleUndo(repository, id, now(), current, before, eventId);
  });
}

export function listAgainCandidates(
  repository: Parameters<typeof queryAgainCandidates>[0],
  prereqIds: string[],
): AgainChildCandidate[] {
  if (!prereqIds.length) return [];
  return queryAgainCandidates(repository, prereqIds);
}

export function resolveCheckedAgainChildren(
  repository: Parameters<typeof listAgainCandidates>[0] & { readonly getNode: (id: string) => Material | null },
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
  getSession(): { readonly id: string; readonly history: readonly string[] } | null;
  applyUndo(event: StudyOperationRow, sessionId?: string): StudySnapshot | null;
}

export function dispatchStudyUndo(
  repository: Repository,
  now: () => number,
  review: UndoSessionTarget,
  reading: {
    getSession(): { readonly id: string; readonly history: readonly string[] } | null;
    applyUndo(
      eventId: string,
      nodeId: string,
      eventSessionId: string,
      source: 'tree' | 'push',
      restore: () => void,
    ): StudySnapshot | null;
  },
  selected: { getSession(): { readonly id: string; readonly history: readonly string[] } | null } | undefined,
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
  return reading.applyUndo(
    String(event.event_id),
    String(event.node_id),
    String(event.session_id),
    readingEventSource(repository, event.event_id),
    () => {
      restoreOperation(repository, event, now());
    },
  );
}
