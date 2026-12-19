/** 校验新卡加入、暂停、再加入原件，区分新链自动恢复与旧冲突手选。 */
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import type { Repository } from '../../core/model';
import {
  markEffectiveEnrollment,
  markRejoinReplay,
  readCardClearWatermark,
  recentCardOperations,
  singlePendingRejoin,
  type StudyChangeRow,
} from '../store';
import type { SyncConflict, SyncOp } from './pure-op-reducer';
import { active, initialSnapshot, unpack } from './review-rejoin';
import { studyChangeFromRow } from './study-changes';
import { parseSchedule, readSchedule, sameScheduleStrict, writeSchedule } from './schedule-state';
import { assertTodoShift, todoSnapshot, writeTodoShift, type TodoShift } from './todo-shift';

function original(row: StudyChangeRow, operation: string) {
  const { details } = unpack(row);
  return (
    /^schedule:[a-f0-9-]{36}$/.test(row.event_id) &&
    details.action === 'queue' &&
    details.operation === operation &&
    !details.target &&
    !details.reset
  );
}

function evidence(
  db: { getSetting(key: `syncResolution:${string}` | `syncDecision:${string}`): unknown },
  id: string,
  records: { key: string; value: string }[],
  event: StudyChangeRow,
  snapshot: StudyChangeRow,
  shift: TodoShift,
) {
  const incoming = studyChangeFromRow(event),
    local = studyChangeFromRow(snapshot);
  const saved = records.find(r => JSON.parse(r.value).detail.opId === incoming.id);
  if (!saved) return;
  const record = JSON.parse(saved.value),
    detail = record.detail;
  const meta = unpack(snapshot).details;
  const key: `syncConflictRecord:${string}` = `syncConflictRecord:${record.file}`;
  if (
    !record.file ||
    saved.key !== key ||
    record.archived !== false ||
    record.at !== incoming.reviewedAt ||
    detail.nodeId !== id ||
    detail.reason !== 'diverged' ||
    detail.opAt !== incoming.reviewedAt ||
    detail.localAt !== incoming.reviewedAt ||
    local.reviewedAt !== incoming.reviewedAt ||
    local.action !== 'snapshot' ||
    meta.target ||
    local.beforeState !== local.afterState ||
    !equal(detail.localState, JSON.parse(local.afterState)) ||
    !equal(meta.todoShift, { previous: shift.previous, next: shift.previous }) ||
    !equal(detail.local, local) ||
    !equal(detail.incoming, incoming) ||
    db.getSetting(`syncResolution:${record.file}`) ||
    db.getSetting(`syncDecision:${JSON.stringify([local.id, incoming.id].sort())}`)
  )
    return;
  return { key, record, incoming, local };
}

function newCardChain(
  db: Parameters<typeof readCardClearWatermark>[0],
  id: string,
  first: StudyChangeRow,
  pause: StudyChangeRow,
  last: StudyChangeRow,
  initial: string,
) {
  if (
    !original(first, 'enroll-review') ||
    !original(pause, 'pause-todo') ||
    !original(last, 'enroll-review') ||
    first.reviewed_at >= pause.reviewed_at ||
    pause.reviewed_at >= last.reviewed_at ||
    first.reviewed_at <= readCardClearWatermark(db, id)
  )
    return;
  const a = unpack(first),
    b = unpack(pause),
    c = unpack(last);
  const shift = b.details.todoShift as TodoShift,
    resume = c.details.todoShift as TodoShift;
  if (
    a.details.pauseId ||
    b.details.enrollmentId !== first.event_id ||
    a.schedule !== pause.before_state ||
    b.schedule !== last.before_state ||
    !initialSnapshot(initial, first.before_state) ||
    !equal(a.details.todoShift, { previous: shift.previous, next: shift.previous }) ||
    !equal(resume, { previous: shift.next, next: shift.next }) ||
    !shift.previous.origin ||
    shift.previous.origin.paused ||
    !shift.next.origin?.paused ||
    shift.previous.pending ||
    shift.next.pending
  )
    return;
  const joined = parseSchedule(a.schedule),
    paused = parseSchedule(b.schedule),
    after = parseSchedule(c.schedule);
  if (
    joined.review?.enabled !== 1 ||
    joined.reading.enabled !== 0 ||
    joined.review.due_at !== first.reviewed_at ||
    !initialSnapshot(
      initial,
      JSON.stringify({
        ...joined,
        review: { ...joined.review, enabled: 0 },
        reading: { ...joined.reading, enabled: 1 },
      }),
    ) ||
    paused.review?.enabled !== 0 ||
    paused.reading.enabled !== 1 ||
    after.review?.enabled !== 1 ||
    after.reading.enabled !== 0 ||
    after.review.due_at !== last.reviewed_at ||
    !sameScheduleStrict(paused, {
      ...joined,
      review: { ...joined.review, enabled: 0 },
      reading: { ...joined.reading, enabled: 1, due_at: paused.reading.due_at },
    }) ||
    !initialSnapshot(
      b.schedule,
      JSON.stringify({ ...after, review: { ...after.review, enabled: 0 }, reading: { ...after.reading, enabled: 1 } }),
    )
  )
    return;
  assertTodoShift(shift, joined, paused);
  assertTodoShift(resume, paused, after);
  return { joined, paused, after, shift, resume };
}

type RejoinEvidence = Parameters<typeof evidence>[0] &
  Parameters<typeof todoSnapshot>[0] &
  Parameters<typeof recentCardOperations>[0] &
  Parameters<typeof readCardClearWatermark>[0] &
  Parameters<typeof readSchedule>[0] &
  Parameters<typeof singlePendingRejoin>[0];

type RestoreRejoin = RejoinEvidence & Parameters<typeof writeTodoShift>[0] & Parameters<typeof writeSchedule>[0];

function plan(db: RejoinEvidence, op: SyncOp) {
  const id = op.nodeId,
    rows = recentCardOperations(db, id, 5).reverse();
  if (rows.length !== 5 || !rows.every(active)) return;
  // 按本机落盘顺序识别 1 S1 0 2 S2、1 S1 2 S2 0、2 S2 1 S1 0。
  const late = rows[4].event_id === op.id;
  const [first, pause, s1, last, s2] = !late
    ? [rows[2], rows[0], rows[1], rows[3], rows[4]]
    : original(rows[0], 'pause-todo')
      ? [rows[4], rows[0], rows[1], rows[2], rows[3]]
      : [rows[4], rows[2], rows[3], rows[0], rows[1]];
  const initial = unpack(s1).schedule;
  if (
    (!late && last.event_id !== op.id) ||
    unpack(last).details.pauseId !== pause.event_id ||
    unpack(s2).schedule !== (late ? initial : unpack(first).schedule)
  )
    return;
  const chain = newCardChain(db, id, first, pause, last, initial);
  if (!chain) return;
  const { joined, after, shift, resume } = chain;
  const now = readSchedule(db, id);
  if (!now || !sameScheduleStrict(now, joined) || !equal(todoSnapshot(db, id), shift.previous)) return;
  const records = singlePendingRejoin(db, id, first.reviewed_at);
  if (records.length !== 2) return;
  const left = evidence(db, id, records, pause, s1, shift),
    right = evidence(db, id, records, last, s2, shift);
  if (!left || !right) return;
  return { after, resume, records: [left, right], first: late ? first.event_id : null, last: last.event_id };
}

export function replayDelayedEnrollment(
  db: RestoreRejoin &
    Parameters<typeof markEffectiveEnrollment>[0] &
    Parameters<typeof markRejoinReplay>[0] & {
      setSetting(key: `syncConflictRecord:${string}`, value: { archived: true; reason: 'replayed-rejoin' }): void;
    },
  op: SyncOp,
) {
  let result;
  try {
    result = plan(db, op);
  } catch {
    return;
  }
  if (!result) return;
  writeTodoShift(db, op.nodeId, result.resume);
  writeSchedule(db, op.nodeId, result.after);
  if (result.first) markEffectiveEnrollment(db, op.nodeId, result.first, result.last);
  for (const { key, record, incoming, local } of result.records) {
    markRejoinReplay(db, op.nodeId, local.id, incoming.id);
    db.setSetting(key, { ...record, archived: true, reason: 'replayed-rejoin' });
  }
  return result.records;
}

// 旧版 021 缺少 pauseId。只允许本机明确采用对端，不能据此自动重放或恢复已过期的本机快照。
function manualPlan(
  db: RejoinEvidence & Pick<Repository, 'ascendingTodoPriority'>,
  file: string,
  conflict: SyncConflict,
) {
  const id = conflict.nodeId;
  if (!db.ascendingTodoPriority || conflict.local?.action !== 'snapshot' || conflict.incoming.action !== 'queue')
    return;
  const rows = recentCardOperations(db, id, 5);
  if (rows.length !== 4 || !rows.every(active)) return;
  const [pause, snapshot, last, first] = rows;
  const local = unpack(snapshot);
  if (
    last.event_id !== conflict.incoming.id ||
    snapshot.event_id !== conflict.local.id ||
    'pauseId' in unpack(last).details ||
    local.schedule !== unpack(first).schedule ||
    local.details.operation !== 'schedule' ||
    JSON.parse(snapshot.after_state).replayedRejoin ||
    readCardClearWatermark(db, id) > 0
  )
    return;
  const chain = newCardChain(db, id, first, pause, last, first.before_state);
  if (!chain) return;
  const current = readSchedule(db, id);
  if (!current || !sameScheduleStrict(current, chain.paused) || !equal(todoSnapshot(db, id), chain.shift.next)) return;
  const digest = createHash('sha256')
    .update(JSON.stringify([last.event_id, JSON.parse(local.schedule), null, local.details.todoShift]))
    .digest('hex');
  if (snapshot.event_id !== 'schedule:' + digest) return;
  // 连已撤销及迟到的评分和阅读也要排除，不能仅检查当前最后评分时间。
  const records = singlePendingRejoin(db, id, 0);
  if (records.length !== 1) return;
  const proof = evidence(db, id, records, last, snapshot, chain.shift);
  if (!proof || proof.record.file !== file || !equal(proof.record.detail, conflict)) return;
  return chain;
}

export function acceptLegacyRejoin(
  db: RestoreRejoin & Pick<Repository, 'ascendingTodoPriority'>,
  file: string,
  conflict: SyncConflict,
): boolean {
  let chain;
  try {
    chain = manualPlan(db, file, conflict);
  } catch {
    return false;
  }
  if (!chain) return false;
  writeTodoShift(db, conflict.nodeId, chain.resume);
  writeSchedule(db, conflict.nodeId, chain.after);
  return true;
}

// 旧版 210 缺少 pauseId。只证明已选再加入覆盖旧暂停，不执行排程，也不替暂停写选择。
export function legacyPauseSuccessor(db: Pick<Repository, 'getNode'> & RejoinEvidence, conflict: SyncConflict) {
  const id = conflict.nodeId;
  if (
    conflict.local?.action !== 'snapshot' ||
    conflict.incoming?.action !== 'queue' ||
    conflict.incoming.kind !== 'schedule' ||
    db.getNode(id)?.kind !== 'cloze'
  )
    return;
  const rows = recentCardOperations(db, id, 6);
  if (rows.length !== 5 || !rows.every(active) || readCardClearWatermark(db, id) > 0) return;
  const [first, s1, pause, s2, last] = rows;
  if (
    pause.event_id !== conflict.incoming.id ||
    s1.event_id !== conflict.local.id ||
    'pauseId' in unpack(last).details ||
    unpack(s1).schedule !== unpack(s2).schedule
  )
    return;
  const chain = newCardChain(db, id, first, pause, last, unpack(s1).schedule);
  if (!chain) return;
  const current = readSchedule(db, id);
  if (!current || !sameScheduleStrict(current, chain.after) || !equal(todoSnapshot(db, id), chain.resume.next)) return;
  const records = singlePendingRejoin(db, id, 0);
  if (records.length !== 1) return;
  const proof = evidence(db, id, records, pause, s1, chain.shift);
  if (!proof || !equal(proof.record.detail, conflict)) return;
  for (const [event, snapshot] of [
    [pause, s1],
    [last, s2],
  ]) {
    const local = unpack(snapshot);
    if (
      local.details.action !== 'snapshot' ||
      local.details.operation !== 'schedule' ||
      local.details.target ||
      snapshot.reviewed_at !== event.reviewed_at ||
      snapshot.before_state !== local.schedule ||
      JSON.parse(snapshot.after_state).replayedRejoin ||
      !equal(local.details.todoShift, { previous: chain.shift.previous, next: chain.shift.previous })
    )
      return;
    const digest = createHash('sha256')
      .update(JSON.stringify([event.event_id, JSON.parse(local.schedule), null, local.details.todoShift]))
      .digest('hex');
    if (snapshot.event_id !== 'schedule:' + digest) return;
  }
  return { incoming: studyChangeFromRow(last), local: studyChangeFromRow(s2) };
}
