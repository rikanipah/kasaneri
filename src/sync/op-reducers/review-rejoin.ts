/** 同卡连续加入、暂停、再加入乱序时，只在原始三事件和未决快照全都吻合后恢复最后一步。 */
import { isDeepStrictEqual as equal } from 'node:util';
import type { Repository } from '../../core/model';
import {
  recentCardOperations,
  singlePendingRejoin,
  markRejoinReplay,
  readStudyChangeRows,
  type StudyChangeRow,
} from '../store';
import type { SyncOp } from './pure-op-reducer';
import { readSchedule, parseSchedule, sameScheduleStrict, writeSchedule, type Schedule } from './schedule-state';
import { assertTodoShift, compatibleShift, writeTodoShift, type TodoShift } from './todo-shift';

const session = 'sync-schedule-v1';
export function unpack(row: StudyChangeRow) {
  const body = JSON.parse(row.after_state);
  return { schedule: body.schedule as string, details: JSON.parse(body.details), text: body.details as string };
}
export function active(row: StudyChangeRow) {
  return row.session_id === session && row.undone_at === null && row.kind === 'schedule';
}

export function directPause(
  db: Parameters<typeof recentCardOperations>[0],
  id: string,
  before: Schedule,
  shift: TodoShift,
) {
  const [last] = recentCardOperations(db, id, 1);
  if (!last || !active(last) || !/^schedule:[a-f0-9-]{36}$/.test(last.event_id)) return;
  try {
    const { schedule, details } = unpack(last);
    if (
      details.operation === 'pause-todo' &&
      details.enrollmentId &&
      schedule === JSON.stringify(before) &&
      equal(details.todoShift?.next, shift.previous)
    )
      return last.event_id;
  } catch {
    return;
  }
}

export function reconciledRejoin(db: Parameters<typeof readStudyChangeRows>[0], a: SyncOp, b: SyncOp) {
  const snapshot = a.action === 'snapshot' ? a : b.action === 'snapshot' ? b : null;
  if (!snapshot) return false;
  const [row] = readStudyChangeRows(db, session, [snapshot.id]);
  return row?.node_id === a.nodeId && JSON.parse(row.after_state).replayedRejoin === (snapshot === a ? b.id : a.id);
}

// 201：同一卡在两端注册时刻可不同。只允许未启用新卡的两处初始到期时间不同。
export function initialSnapshot(saved: string, expected: string) {
  const local = parseSchedule(saved),
    source = parseSchedule(expected);
  const a = local.review,
    b = source.review;
  if (!a || !b || a.enabled || a.stage || !local.reading.enabled) return false;
  const left = JSON.parse(a.state),
    right = JSON.parse(b.state);
  if (
    left.scheduleStatus !== 'new' ||
    left.reps !== 0 ||
    left.dueAt !== new Date(a.due_at).toISOString() ||
    right.dueAt !== new Date(b.due_at).toISOString() ||
    !equal({ ...left, dueAt: right.dueAt }, right)
  )
    return false;
  return sameScheduleStrict({ ...local, review: { ...a, due_at: b.due_at, state: b.state } }, source);
}

type RejoinReader = Parameters<typeof recentCardOperations>[0] &
  Parameters<typeof readSchedule>[0] &
  Parameters<typeof compatibleShift>[0] &
  Parameters<typeof singlePendingRejoin>[0] & {
    getSetting(key: `syncResolution:${string}` | `syncDecision:${string}`): unknown;
  };

function candidate(db: RejoinReader, op: SyncOp, enrollment: string, prior: Schedule, pause: TodoShift) {
  const rows = recentCardOperations(db, op.nodeId, 4);
  if (rows.length !== 4 || !rows.every(active)) return;
  const early = rows[1].event_id === enrollment;
  const [middle, snapshot, last, first] = early ? [rows[0], rows[2], rows[3], rows[1]] : rows;
  if (
    middle.event_id !== op.id ||
    first.event_id !== enrollment ||
    snapshot.reviewed_at !== last.reviewed_at ||
    first.reviewed_at >= op.reviewedAt ||
    op.reviewedAt >= last.reviewed_at
  )
    return;
  const start = unpack(first),
    resumed = unpack(last),
    local = unpack(snapshot);
  const details = resumed.details;
  if (
    start.details.operation !== 'enroll-review' ||
    start.details.action !== 'queue' ||
    details.operation !== 'enroll-review' ||
    details.action !== 'queue' ||
    details.pauseId !== op.id ||
    details.target ||
    details.reset ||
    local.details.action !== 'snapshot' ||
    local.details.target ||
    start.schedule !== op.beforeState ||
    last.before_state !== op.afterState ||
    (early
      ? start.details.reset ||
        start.details.target ||
        !equal(start.details.todoShift?.previous, pause.previous) ||
        !initialSnapshot(local.schedule, first.before_state)
      : local.schedule !== start.schedule) ||
    snapshot.before_state !== local.schedule ||
    !sameScheduleStrict(prior, parseSchedule(start.schedule)) ||
    !equal(start.details.todoShift?.next, pause.previous) ||
    !equal(local.details.todoShift?.next, pause.previous) ||
    !equal(details.todoShift?.previous, pause.next) ||
    !equal(details.todoShift?.next, pause.next)
  )
    return;
  const now = readSchedule(db, op.nodeId),
    before = parseSchedule(last.before_state),
    after = parseSchedule(resumed.schedule);
  if (
    !now ||
    !sameScheduleStrict(now, before) ||
    before.review?.enabled !== 0 ||
    after.review?.enabled !== 1 ||
    before.reading.enabled !== 1 ||
    after.reading.enabled !== 0 ||
    !compatibleShift(db, op.nodeId, details.todoShift, now, before, after)
  )
    return;
  assertTodoShift(details.todoShift, before, after);
  const conflicts = singlePendingRejoin(db, op.nodeId, first.reviewed_at);
  if (conflicts.length !== 1) return;
  const { key, value } = conflicts[0],
    record = JSON.parse(value);
  const { local: left, incoming: right } = record.detail;
  if (
    left.id !== snapshot.event_id ||
    right.id !== last.event_id ||
    right.details !== resumed.text ||
    left.details !== local.text ||
    right.beforeState !== op.afterState ||
    right.afterState !== resumed.schedule ||
    left.afterState !== local.schedule ||
    db.getSetting(`syncResolution:${record.file}`) ||
    db.getSetting(`syncDecision:${JSON.stringify([left.id, right.id].sort())}`)
  )
    return;
  return { key, record, after, shift: details.todoShift as TodoShift, snapshot: left.id, resumed: right.id };
}

export function replayRejoin(db: Repository, op: SyncOp, enrollment: string, prior: Schedule, pause: TodoShift) {
  let plan;
  try {
    plan = candidate(db, op, enrollment, prior, pause);
  } catch {
    return;
  }
  if (!plan) return;
  writeTodoShift(db, op.nodeId, plan.shift);
  writeSchedule(db, op.nodeId, plan.after);
  markRejoinReplay(db, op.nodeId, plan.snapshot, plan.resumed);
  db.setSetting(plan.key, { ...plan.record, archived: true, reason: 'replayed-rejoin' });
}
