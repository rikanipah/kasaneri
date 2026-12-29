/** 记录和回放排程变化、撤销与状态标签事件。 */
import { t } from '../../core/i18n';
import { createHash, randomUUID } from 'node:crypto';
import type { Repository } from '../../core/model';
import {
  readSchedule,
  parseSchedule,
  writeSchedule,
  sameSchedule,
  sameScheduleStrict,
  sameReadingProgress,
  sameReviewProgress,
  sameTag,
  writeBurial,
  type Schedule,
} from './schedule-state';
export {
  readSchedule,
  parseSchedule,
  writeSchedule,
  validateSchedule,
  syncedDayLearning,
  sameSchedule,
  sameScheduleStrict,
  type Schedule,
} from './schedule-state';
import type { SyncOp } from './engine';
import { burialOrder, lateBurial } from './burial-order';
import { enrollmentDecisions, decisionEnrollmentId } from './decision-enrollment';
import { directPause, replayRejoin } from './review-rejoin';
export { reconciledRejoin } from './review-rejoin';
import {
  assertTodoShift,
  compatibleShift,
  matchesTodoSide,
  excerptUndoId,
  takeTodoSnapshot,
  todoFields,
  todoShift,
  writeTodoShift,
  type TodoShift,
} from './todo-shift';
export { takeTodoSnapshot, clearTodoExtras } from './todo-shift';
import { appendSyncOp, touchSyncOp } from './op-stream';
import { historyPair, scheduleReverseId, type HistoryDetails } from './schedule-history';
import {
  activeExcerptRows,
  enrollmentSource,
  repeatedPause,
  insertClearOperation,
  localClearId,
  removeTodoSetting,
  localScheduleEvent,
  consumeScheduleEvent,
  insertStudyOperation,
  markStudyOperationUndone,
  markUndoTarget,
  readCardClearWatermark,
  readStudyChangeRows,
  readUndoneAt,
  setNodeTag,
  studyClearPrefix,
  writeReadingSchedule,
} from '../store';

export { localClearId };
export const studyChangeSession = 'sync-schedule-v1';
export const studyChangePrefix = 'schedule:';
type UndoTarget = { id: string; kind: 'fsrs' | 'reading'; at: number };

type Change = HistoryDetails & {
  pauseId?: string;
  decisionPairs?: string[][];
  decisionEnrollmentId?: string;
  enrollmentId?: string;
  burialOrder?: number;
  todoShift?: TodoShift;
  action: 'queue' | 'undo' | 'snapshot' | 'tags';
  target?: UndoTarget;
  reset?: boolean;
  category?: LedgerCategory;
  operation?: string;
  groupId?: string;
};

/** 记录归属：复习记录 / 待办记录 / 操作记录 / 清除记录。 */
export type LedgerCategory = 'review' | 'todo' | 'operation' | 'clear';
/** 写入记录时附带的归属说明；未显式标注的操作记录默认归入操作账本。 */
export type ChangeMeta = {
  reset?: boolean;
  category?: LedgerCategory;
  operation?: string;
  groupId?: string;
  excerptEvent?: string;
};

export function recordTagChange(db: Repository, id: string, at: number, before: Schedule, after: Schedule): void {
  if (!!before.later === !!after.later && sameTag(before.hold, after.hold) && sameTag(before.buried, after.buried))
    return;
  store(db, makeChange(db, id, at, before, after, { action: 'tags' }));
}

type LocalUndo = {
  todoBurialUntil?: number;
  todoBefore?: unknown[];
  todoAfter?: unknown[];
  priorPriority?: number | null;
  batch?: { id: string; size: number };
};

function store(
  db: Repository,
  op: SyncOp,
  local?:
    | (LocalUndo & { localClear: string | null; localGroup?: string; compensation?: boolean })
    | { historyId: string; operation: 'excerpt' }
    | { compensation: true },
): boolean {
  // 本地写入和重放都在同一事务内登记事件与游标。外层有事务时使用保存点。
  return db.transaction(() => {
    const inserted = insertStudyOperation(
      db,
      op.id,
      studyChangeSession,
      op.nodeId,
      op.reviewedAt,
      op.beforeState,
      JSON.stringify({ schedule: op.afterState, details: op.details, ...local }),
    );
    if (inserted) appendSyncOp(db, 'study', op.id);
    return inserted;
  });
}

function makeChange(
  db: Parameters<typeof burialOrder>[0],
  nodeId: string,
  at: number,
  before: Schedule,
  after: Schedule,
  details: Change,
  id = studyChangePrefix + randomUUID(),
  meta?: ChangeMeta,
): SyncOp {
  const annotated: Change = {
    ...details,
    ...meta,
    burialOrder: burialOrder(db, nodeId, at, before, after),
    category: meta?.category ?? details.category ?? 'operation',
    operation: meta?.operation ?? details.operation ?? 'schedule',
    groupId: meta?.groupId ?? details.groupId,
  };
  return {
    id,
    kind: 'schedule',
    nodeId,
    reviewedAt: at,
    beforeState: JSON.stringify(before),
    afterState: JSON.stringify(after),
    details: JSON.stringify(annotated),
    rating: null,
    action: details.action,
    algorithmVersion: null,
    undoneAt: null,
  };
}

/** 写入排程变更记录；返回该操作事件的编号（未落库时为 null），供回写/撤销按事件身份判定清除前后。 */
export function recordStudyChange(
  db: Repository,
  id: string,
  at: number,
  before: Schedule,
  after: Schedule,
  target?: UndoTarget,
  meta?: ChangeMeta,
  local?: LocalUndo,
): string | null {
  if (!target && !meta && sameSchedule(before, after)) return null;
  const payload: Change = target ? { action: 'undo', target } : { action: 'queue' };
  if (db.ascendingTodoPriority && meta?.operation === 'pause-todo') payload.enrollmentId = enrollmentSource(db, id);
  if (payload.enrollmentId && before.review)
    payload.decisionEnrollmentId = decisionEnrollmentId(db, id, before.review.state);
  payload.todoShift = todoShift(db, id, local?.todoBefore);
  if (meta?.operation === 'enroll-review' && !meta.reset && payload.todoShift) {
    payload.pauseId = directPause(db, id, before, payload.todoShift);
    if (!payload.pauseId) payload.decisionPairs = enrollmentDecisions(db, id);
  }
  const reverse =
    meta?.operation === 'excerpt-sync' && payload.todoShift
      ? (excerptUndoId(id, payload.todoShift.previous.pending) ??
        (meta.excerptEvent ? studyChangePrefix + meta.excerptEvent : undefined))
      : undefined;
  const op = makeChange(db, id, at, before, after, payload, reverse, meta);
  if (local?.todoBefore) local = { ...local, todoAfter: takeTodoSnapshot(db, id) };
  store(db, op, {
    localClear: localClearId(db, id),
    localGroup: meta?.groupId,
    compensation: !!target || meta?.operation === 'excerpt-sync',
    ...local,
  });
  // 首摘本机展示行与同步凭据同一事件，清除基线也须看到同一撤销时刻。
  if (meta?.operation === 'excerpt-sync' && meta.excerptEvent && payload.todoShift?.previous.pending)
    markStudyOperationUndone(db, studyChangePrefix + meta.excerptEvent, id, at);
  return op.id;
}

type UndoReader = Parameters<typeof localClearId>[0] &
  Parameters<typeof localScheduleEvent>[0] &
  Parameters<typeof takeTodoSnapshot>[0] & {
    getNode(id: string): Pick<NonNullable<ReturnType<Repository['getNode']>>, 'priority'> | null;
  };

/** 本地撤销同时校验清除周期、操作顺序和原始快照，拒绝旧请求借用新事件身份。 */
export function scheduleUndoStatus(
  db: UndoReader,
  id: string,
  eventId: string | undefined,
  before: Schedule,
  after: Schedule,
  todoBurial = false,
) {
  const clear = localClearId(db, id);
  if (!eventId) return clear ? 'cleared' : 'conflict';
  const row = localScheduleEvent(db, id, eventId);
  if (!row) return clear ? 'cleared' : 'conflict';
  const value = JSON.parse(row.after_state);
  if ((value.todoBurialUntil !== undefined) !== todoBurial) return 'conflict';
  if (value.localClear !== clear) return clear ? 'cleared' : 'conflict';
  if (
    row.undone_at !== null ||
    row.newer ||
    value.compensation ||
    !sameScheduleStrict(before, parseSchedule(row.before_state)) ||
    !sameScheduleStrict(after, parseSchedule(value.schedule))
  )
    return 'conflict';
  if (value.priorPriority !== undefined && db.getNode(id)?.priority !== 5) return 'conflict';
  if (value.todoBefore && JSON.stringify(value.todoAfter) !== JSON.stringify(takeTodoSnapshot(db, id)))
    return 'conflict';
  return { priorPriority: value.priorPriority, batch: value.batch } as LocalUndo;
}

export function assertScheduleUndo(
  db: UndoReader,
  id: string,
  eventId: string | undefined,
  before: Schedule,
  after: Schedule,
) {
  const status = scheduleUndoStatus(db, id, eventId, before, after);
  if (status === 'cleared') throw Error(t('卡片已清除算法数据，旧请求已失效。'));
  if (status === 'conflict' || status.batch) throw Error(t('卡片的排程已变化，无法撤销。'));
}

/** 撤销与消费原事件同事务处理。反向同步记录不作为新的本地栈顶。 */
export function recordScheduleUndo(
  db: Repository,
  id: string,
  at: number,
  before: Schedule,
  after: Schedule,
  eventId?: string,
) {
  let previous: unknown[] | undefined;
  if (eventId) {
    const row = localScheduleEvent(db, id, eventId);
    const saved = row && JSON.parse(row.after_state).todoBefore;
    if (Array.isArray(saved) && saved.length === todoFields.length) {
      previous = takeTodoSnapshot(db, id);
      todoFields.forEach((field, index) => {
        if (saved[index] === null) removeTodoSetting(db, id, field);
        else db.setSetting(field + ':' + id, saved[index]);
      });
    }
    consumeScheduleEvent(db, id, eventId, at);
  }
  const undoScheduleId = before.hold !== after.hold || before.buried !== after.buried ? eventId : undefined;
  const op = makeChange(
    db,
    id,
    at,
    before,
    after,
    { action: 'queue', todoShift: todoShift(db, id, previous), undoScheduleId },
    undoScheduleId ? scheduleReverseId(id, undoScheduleId) : undefined,
  );
  store(db, op, { localClear: localClearId(db, id), compensation: true });
}

/** 写一条不可逆的清除记录：只留卡片、时间与类型，不带排程快照，也不进入同步事件流。 */
export function recordClearChange(db: Repository, id: string, at: number): void {
  if (!insertClearOperation(db, studyClearPrefix + randomUUID(), id, at)) throw Error(t('资料库完整性校验失败。'));
}

export function studyChangeRows(db: Parameters<typeof readStudyChangeRows>[0], ids: string[]) {
  return readStudyChangeRows(db, studyChangeSession, ids);
}

export function studyChangeFromRow(row: ReturnType<typeof studyChangeRows>[number]): SyncOp {
  const { schedule, details } = JSON.parse(String(row.after_state)) as { schedule: string; details: string };
  return {
    id: String(row.event_id),
    kind: 'schedule',
    nodeId: String(row.node_id),
    reviewedAt: Number(row.reviewed_at),
    beforeState: String(row.before_state),
    afterState: schedule,
    details,
    rating: null,
    action: (JSON.parse(details) as Change).action,
    algorithmVersion: null,
    undoneAt: null,
  };
}

function change(op: SyncOp): Change {
  const details = JSON.parse(op.details) as Change;
  if (!details || !['queue', 'undo', 'snapshot', 'tags'].includes(details.action)) throw Error(t('同步排程操作无效。'));
  if (
    details.enrollmentId !== undefined &&
    (details.operation !== 'pause-todo' ||
      details.action !== 'queue' ||
      typeof details.enrollmentId !== 'string' ||
      !/^schedule:[a-f0-9-]{36}$/.test(details.enrollmentId))
  )
    throw Error(t('同步排程操作无效。'));
  if (details.target) {
    const target = details.target;
    if (
      !['fsrs', 'reading'].includes(target.kind) ||
      typeof target.id !== 'string' ||
      !/^[\w:-]{8,80}$/.test(target.id) ||
      !Number.isSafeInteger(target.at) ||
      target.at <= 0
    )
      throw Error(t('撤销引用无效。'));
  }
  if (details.action === 'undo' && !details.target) throw Error(t('撤销缺少原操作。'));
  return details;
}

function setUndo(db: Repository, op: SyncOp, target: UndoTarget, undone: boolean) {
  const table = target.kind === 'fsrs' ? 'review_log' : 'reading_log';
  const value = undone ? target.at : null;
  const updated = markUndoTarget(db, table, target.id, op.nodeId, value);
  if (updated) touchSyncOp(db, target.kind === 'fsrs' ? 'review' : 'reading', target.id);
  markStudyOperationUndone(db, target.id, op.nodeId, value);
}

// 安卓留存操作可能多带一个与 state 完全相同的 stage 镜像；仅比较已生效的留存后态，原事件不改写。
function matchesHeldResult(current: Schedule, after: Schedule) {
  if (sameSchedule(current, after)) return true;
  const a = current.review, b = after.review;
  if (!current.hold || !after.hold || !a || !b || a.stage !== b.stage || a.enabled || b.enabled) return false;
  if (!b.state.includes('"stage"')) return false;
  const state = JSON.parse(b.state);
  if (state?.stage !== b.stage || state.state !== b.stage) return false;
  const { stage: _mirror, ...original } = state;
  return JSON.stringify(original) === a.state && sameSchedule(current, { ...after, review: { ...b, state: a.state } });
}

export function applyStudyChange(db: Repository, op: SyncOp, current: Schedule) {
  const details = change(op),
    before = parseSchedule(op.beforeState),
    after = parseSchedule(op.afterState);
  // 清除水位之前的入站排程请求一律拒绝：清除不可逆，旧请求不得把已清除的状态写回。
  if (op.reviewedAt <= readCardClearWatermark(db, op.nodeId)) return { status: 'skipped' as const };
  const shift = db.ascendingTodoPriority ? details.todoShift : undefined;
  if (shift !== undefined) assertTodoShift(shift, before, after);
  const late = lateBurial(db, op, before, after, details.burialOrder);
  if (details.action === 'tags') {
    if (!store(db, op)) return { status: 'skipped' as const };
    if (!!before.later !== !!after.later) setNodeTag(db, op.nodeId, 'later', !!after.later);
    if (!sameTag(before.hold, after.hold)) setNodeTag(db, op.nodeId, 'hold', after.hold);
    if (!late && before.buried !== after.buried) writeBurial(db, op.nodeId, after);
    return { status: 'applied' as const };
  }
  if (!!current.review !== !!after.review || !!before.review !== !!after.review) return { status: 'skipped' as const };
  const pair = historyPair(db, studyChangeSession, op, details, before, after);
  if (!store(db, op, pair.annotation) || details.action === 'snapshot') return { status: 'skipped' as const };
  if (pair.undone) markStudyOperationUndone(db, pair.undone.id, op.nodeId, pair.undone.at);
  if (pair.skip || late) return { status: 'skipped' as const };
  const reverse = shift && details.operation === 'excerpt-sync' && excerptUndoId(op.nodeId, shift.next.pending);
  if (reverse && studyChangeRows(db, [reverse]).length) return { status: 'skipped' as const };
  // 两端从同一排程暂停，其中一端已经重新加入。保留第二条历史，勿再次暂停。
  if (
    shift &&
    details.operation === 'pause-todo' &&
    current.review?.enabled &&
    (details.enrollmentId || !sameScheduleStrict(current, before)) &&
    matchesTodoSide(db, op.nodeId, current, shift, after) &&
    repeatedPause(db, op.nodeId, op.id, op.beforeState, op.afterState, op.details, JSON.stringify(current))
  )
    return { status: 'skipped' as const };
  if (
    shift
      ? !compatibleShift(db, op.nodeId, shift, current, before, after)
      : !sameSchedule(current, before) && !matchesHeldResult(current, after)
  ) {
    let target: UndoTarget | undefined;
    if (details.target) {
      const table = details.target.kind === 'fsrs' ? 'review_log' : 'reading_log';
      if (readUndoneAt(db, table, details.target.id, op.nodeId)?.undone_at) target = details.target;
    }
    // 用户选本机后，另一端也要恢复同一笔待评价来源。只保存同步所需字段。
    const localShift = shift ? todoShift(db, op.nodeId, takeTodoSnapshot(db, op.nodeId)) : undefined;
    if (localShift) assertTodoShift(localShift, current, current);
    // 两端各自首摘时用同一对原始事件裁决，避免镜像冲突产生两套互不相认的选择。
    const pending = localShift?.next.pending;
    if (pending && details.excerptEvent && shift?.next.pending) {
      const originals = activeExcerptRows(db, op.nodeId, pending.triggeredAt)
        .filter(row => row.event_id !== op.id)
        .map(studyChangeFromRow)
        .filter(candidate => {
          const prior = change(candidate),
            side = parseSchedule(candidate.afterState);
          return (
            prior.excerptEvent &&
            prior.todoShift &&
            sameScheduleStrict(current, side) &&
            matchesTodoSide(db, op.nodeId, current, prior.todoShift, side)
          );
        });
      if (originals.length === 1) return { status: 'conflict' as const, local: originals[0] };
    }
    const id =
      studyChangePrefix +
      createHash('sha256')
        .update(JSON.stringify(localShift ? [op.id, current, target, localShift] : [op.id, current, target]))
        .digest('hex');
    const local = makeChange(
      db,
      op.nodeId,
      op.reviewedAt,
      current,
      current,
      { action: 'snapshot', target, todoShift: localShift },
      id,
    );
    store(db, local);
    return { status: 'conflict' as const, local, rejoin: !!shift && details.operation === 'enroll-review' };
  }
  const dayLearning = after.review?.day_learning;
  if (shift) writeTodoShift(db, op.nodeId, shift);
  if (shift && details.operation === 'excerpt-sync') {
    const r = after.reading;
    writeReadingSchedule(db, op.nodeId, r.enabled, r.due_at, r.interval_ms, r.reps, r.last_read_at);
    return { status: 'applied' as const };
  }
  if (
    (shift && current.reading.due_at !== after.reading.due_at) ||
    (after.buriedUntil !== undefined && after.buriedUntil !== current.buriedUntil) ||
    !matchesHeldResult(current, after) ||
    details.action === 'undo' ||
    (dayLearning !== undefined && current.review?.day_learning !== dayLearning)
  )
    writeSchedule(db, op.nodeId, after);
  if (details.target) setUndo(db, op, details.target, true);
  if (shift && details.operation === 'pause-todo' && details.enrollmentId)
    replayRejoin(db, op, details.enrollmentId, current, shift);
  return { status: 'applied' as const, rejoin: !!shift && details.operation === 'enroll-review' };
}

export function selectStudyChange(db: Repository, left: SyncOp, right: SyncOp, selected: SyncOp): void {
  const current = readSchedule(db, selected.nodeId);
  const a = parseSchedule(left.afterState),
    b = parseSchedule(right.afterState);

  const known =
    current &&
    [a, b].some(value => value.leech === current.leech && !!value.later === !!current.later) &&
    [a, b].some(value => sameTag(value.hold, current.hold) && sameTag(value.buried, current.buried)) &&
    [a, b].some(
      value => value.review?.enabled === current.review?.enabled && value.reading.enabled === current.reading.enabled,
    ) &&
    [a, b].some(value => sameReviewProgress(value.review, current.review)) &&
    [a, b].some(value => sameReadingProgress(value.reading, current.reading));
  if (!known) throw Error(t('卡片的排程已变化，旧冲突不能覆盖。'));
  const first = change(left),
    second = change(right);
  if (
    db.ascendingTodoPriority &&
    first.todoShift &&
    second.todoShift &&
    !matchesTodoSide(db, selected.nodeId, current, first.todoShift, a) &&
    !matchesTodoSide(db, selected.nodeId, current, second.todoShift, b)
  )
    throw Error(t('卡片的排程已变化，旧冲突不能覆盖。'));
  const target = first.target ?? second.target;
  const shift = db.ascendingTodoPriority && change(selected).todoShift;
  if (shift) {
    assertTodoShift(shift, parseSchedule(selected.beforeState), parseSchedule(selected.afterState));
    writeTodoShift(db, selected.nodeId, shift);
  }
  writeSchedule(db, selected.nodeId, selected.id === left.id ? a : b);
  if (target) setUndo(db, selected, target, !!change(selected).target);
}
