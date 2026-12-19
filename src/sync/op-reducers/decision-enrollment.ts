/** 旧版 210 两项手选之后重新加入，必须等两项裁决在本机生效。 */
import {
  readPendingSyncOps,
  priorEnrollmentReference,
  undoneGradeReference,
  recentCardOperations,
  readCardClearWatermark,
  isClearedReplay,
  readStudyChangeRows,
} from '../store';
import { active, unpack } from './review-rejoin';
import { isValidIncomingSyncOp, type SyncOp } from './pure-op-reducer';

type DecisionReader = { getSetting(key: `syncDecision:${string}`): unknown };
type DecisionHistory = DecisionReader &
  Parameters<typeof recentCardOperations>[0] &
  Parameters<typeof readCardClearWatermark>[0];
type GradeHistory = Parameters<typeof recentCardOperations>[0] &
  Parameters<typeof priorEnrollmentReference>[0] &
  Parameters<typeof undoneGradeReference>[0];
type EnrollmentHistory = Parameters<typeof readCardClearWatermark>[0] &
  Parameters<typeof isClearedReplay>[0] &
  Parameters<typeof readStudyChangeRows>[0];

const eventId = /^schedule:[a-f0-9-]{36}$/;
const snapshotId = /^schedule:[a-f0-9]{64}$/;
const decision = (db: DecisionReader, pair: string[]) =>
  db.getSetting(`syncDecision:${JSON.stringify(pair)}`) as { operationId: string } | null;

export function enrollmentDecisions(db: DecisionHistory, id: string) {
  const rows = recentCardOperations(db, id, 5);
  if (rows.length !== 5 || !rows.every(active)) return;
  const [first, s1, pause, s2, last] = rows;
  if (
    !(first.reviewed_at < pause.reviewed_at && pause.reviewed_at < last.reviewed_at) ||
    s1.reviewed_at !== pause.reviewed_at ||
    s2.reviewed_at !== last.reviewed_at ||
    first.reviewed_at <= readCardClearWatermark(db, id)
  )
    return;
  const pairs = [[last.event_id, s2.event_id].sort(), [pause.event_id, s1.event_id].sort()];
  if (
    decision(db, pairs[0])?.operationId !== s2.event_id ||
    !pairs[1].includes(decision(db, pairs[1])?.operationId ?? '')
  )
    return;
  try {
    if (
      unpack(first).details.operation === 'enroll-review' &&
      unpack(s1).details.action === 'snapshot' &&
      unpack(s2).details.action === 'snapshot' &&
      unpack(pause).details.operation === 'pause-todo' &&
      unpack(pause).details.enrollmentId === first.event_id &&
      unpack(last).details.operation === 'enroll-review' &&
      !unpack(last).details.pauseId
    )
      return pairs;
  } catch {
    return;
  }
}

function pairsOf(op: SyncOp): string[][] | undefined {
  if (
    !op ||
    op.kind !== 'schedule' ||
    !isValidIncomingSyncOp(op, 'schedule:', 'memory:') ||
    typeof op.details !== 'string' ||
    !op.details.includes('decisionPairs')
  )
    return;
  try {
    const details = JSON.parse(op.details);
    const pairs = details.decisionPairs;
    if (
      details.action === 'queue' &&
      details.operation === 'enroll-review' &&
      !details.reset &&
      details.todoShift &&
      Array.isArray(pairs) &&
      pairs.length === 2 &&
      pairs.every(
        pair =>
          Array.isArray(pair) &&
          pair.length === 2 &&
          pair.every(id => typeof id === 'string') &&
          pair[0] < pair[1] &&
          pair.some(id => eventId.test(id)) &&
          pair.some(id => snapshotId.test(id)),
      ) &&
      new Set(pairs.flat()).size === 4 &&
      !pairs.flat().includes(op.id)
    )
      return pairs;
  } catch {
    return;
  }
}

// 撤销后重新评分，只恢复原加入依赖。评分前序仍由有效日志决定，不能指向已撤销的评分。
function restoredEnrollment(db: GradeHistory, id: string, before: string, previous: unknown) {
  const [undo, grade, prior] = recentCardOperations(db, id, 3);
  if (!prior || grade.kind !== 'fsrs' || grade.undone_at !== undo.reviewed_at || prior.undone_at !== null) return;
  const { details, schedule } = unpack(undo);
  const target = details.target;
  if (
    target?.kind !== 'fsrs' ||
    target.id !== grade.event_id ||
    target.at !== undo.reviewed_at ||
    JSON.parse(schedule).review?.state !== before
  )
    return;
  const ref = undoneGradeReference(db, id, target.id, target.at, before, JSON.parse(undo.before_state).review.state);
  if (typeof ref !== 'string' || !eventId.test(ref)) return;
  if (prior.kind === 'fsrs') {
    if (prior.event_id === previous && priorEnrollmentReference(db, id, prior.event_id, before) === ref) return ref;
  } else if (active(prior) && prior.event_id === ref) {
    const source = unpack(prior);
    if (
      source.details.operation === 'enroll-review' &&
      source.details.decisionPairs &&
      JSON.parse(source.schedule).review?.state === before
    )
      return ref;
  }
}

// 评分或再次暂停可能先于加入记录到达。只在同一次加入的连续评分链上传递依赖。
export function decisionEnrollmentId(db: GradeHistory, id: string, before: string, previous?: unknown) {
  const [row] = recentCardOperations(db, id, 1);
  if (!row) return;
  if (row.kind === 'fsrs' && row.undone_at === null && row.event_id === previous)
    return priorEnrollmentReference(db, id, row.event_id, before);
  if (!active(row)) return;
  try {
    const { details, schedule } = unpack(row);
    if (details.action === 'undo' && previous !== undefined) return restoredEnrollment(db, id, before, previous);
    if (details.operation === 'enroll-review' && details.decisionPairs && JSON.parse(schedule).review?.state === before)
      return row.event_id;
  } catch {
    return;
  }
}

export function missingEnrollment(db: EnrollmentHistory, op: SyncOp, incoming: Map<string, string>) {
  if (
    (op.kind !== 'fsrs' && op.kind !== 'schedule') ||
    typeof op.details !== 'string' ||
    !op.details.includes('decisionEnrollmentId')
  )
    return false;
  try {
    const details = JSON.parse(op.details);
    const id = details.decisionEnrollmentId;
    if (op.kind === 'schedule' && (details.operation !== 'pause-todo' || details.enrollmentId !== id)) return false;
    if (
      typeof id !== 'string' ||
      !eventId.test(id) ||
      incoming.get(id) === op.nodeId ||
      op.reviewedAt <= readCardClearWatermark(db, op.nodeId) ||
      isClearedReplay(db, op.nodeId, id, 'schedule')
    )
      return false;
    return !readStudyChangeRows(db, 'sync-schedule-v1', [id]).some(row => row.node_id === op.nodeId);
  } catch {
    return false;
  }
}

// 操作在裁决之后才到时，同一批带上先到的评分和暂停，避免要求对端再发一轮。
export function includeEnrollmentFollowers(db: Parameters<typeof readPendingSyncOps>[0], ops: SyncOp[]) {
  if (ops.length >= 5000) return ops;
  const enrollments = new Map(ops.filter(op => pairsOf(op)).map(op => [op.id, op.nodeId]));
  if (!enrollments.size) return ops;
  const present = new Set(ops.map(op => op?.id));
  const result = ops.slice();
  for (const row of readPendingSyncOps(db)) {
    const op = JSON.parse(row.value) as SyncOp;
    if (
      present.has(op.id) ||
      (op.kind !== 'fsrs' && op.kind !== 'schedule') ||
      typeof op.details !== 'string' ||
      !op.details.includes('decisionEnrollmentId')
    )
      continue;
    try {
      const id = JSON.parse(op.details).decisionEnrollmentId;
      if (enrollments.get(id) !== op.nodeId) continue;
      result.push(op);
      if (result.length === 5000) break;
    } catch {
      continue;
    }
  }
  return result;
}

export function pendingEnrollments(db: {
  readonly sync: { listSettingsByGlob(pattern: 'syncPendingOp:schedule:*'): string[] };
}): SyncOp[] {
  return db.sync
    .listSettingsByGlob('syncPendingOp:schedule:*')
    .map(raw => JSON.parse(raw) as SyncOp)
    .filter(op => pairsOf(op));
}

// 只控制暂存顺序，不从事件中读取选择结果，也不代替正常的排程兼容性校验。
export function waitingForDecisions(
  db: DecisionHistory & EnrollmentHistory & Parameters<typeof pendingEnrollments>[0],
  ops: SyncOp[],
  clockLimit: number,
) {
  const waiting = new Map<string, number>();
  const incoming = new Map<string, string>();
  const batch = new Set(ops.map(op => op?.id));
  const rejected = new Set<SyncOp>();
  const seen = new Set<string>();
  for (const op of [...pendingEnrollments(db), ...ops]) {
    const pairs = pairsOf(op);
    if (
      !pairs ||
      op.undoneAt ||
      op.reviewedAt > clockLimit ||
      op.reviewedAt <= readCardClearWatermark(db, op.nodeId) ||
      isClearedReplay(db, op.nodeId, op.id, 'schedule')
    )
      continue;
    // 已入账的事件不能用重发包重新建立等待。已有完整原件时，禁止替换同卡引用。
    if (seen.has(op.id)) continue;
    seen.add(op.id);
    const rows = readStudyChangeRows(db, 'sync-schedule-v1', [op.id, ...pairs.flat()]);
    if (rows.some(row => row.event_id === op.id)) continue;
    if (
      rows.some(row => row.node_id !== op.nodeId) ||
      pairs.some(pair => {
        const sides = rows.filter(row => pair.includes(row.event_id));
        if (sides.length === 2) return sides[0].reviewed_at !== sides[1].reviewed_at;
        if (sides.length !== 1) return false;
        const known = sides[0];
        return recentCardOperations(db, op.nodeId, 5).some(
          row =>
            row.reviewed_at === known.reviewed_at &&
            eventId.test(row.event_id) !== eventId.test(known.event_id) &&
            !pair.includes(row.event_id),
        );
      })
    ) {
      rejected.add(op);
      continue;
    }
    if (batch.has(op.id)) incoming.set(op.id, op.nodeId);
    if (pairs.some(pair => !decision(db, pair)))
      waiting.set(op.nodeId, Math.min(waiting.get(op.nodeId) ?? Infinity, op.reviewedAt));
  }
  return { waiting, rejected, incoming };
}

// 同批两项按原手选依赖处理。必须先核实同卡两份原件和快照，不能仅凭对端给出的顺序调整。
export function orderEnrollmentDecisions<T extends { pair: string[]; operationId: string }>(
  db: Parameters<typeof pendingEnrollments>[0] & Parameters<typeof readStudyChangeRows>[0],
  values: T[],
) {
  if (values.length < 2) return values;
  const ordered = values.slice();
  for (const op of pendingEnrollments(db)) {
    const pairs = pairsOf(op)!;
    const indexes = pairs.map(pair =>
      ordered.findIndex(v => Array.isArray(v?.pair) && v.pair.length === 2 && pair.every(id => v.pair.includes(id))),
    );
    const [later, earlier] = indexes;
    if (
      earlier < 0 ||
      later <= earlier ||
      typeof ordered[later].operationId !== 'string' ||
      !snapshotId.test(ordered[later].operationId) ||
      !pairs[0].includes(ordered[later].operationId)
    )
      continue;
    const rows = readStudyChangeRows(db, 'sync-schedule-v1', pairs.flat());
    if (rows.length !== 4 || !rows.every(row => active(row) && row.node_id === op.nodeId)) continue;
    const [last, pause] = pairs.map(
      pair => rows.find(row => pair.includes(row.event_id) && eventId.test(row.event_id))!,
    );
    if (last.reviewed_at <= pause.reviewed_at || last.reviewed_at >= op.reviewedAt) continue;
    try {
      if (
        unpack(last).details.operation !== 'enroll-review' ||
        unpack(pause).details.operation !== 'pause-todo' ||
        last.before_state !== unpack(pause).schedule ||
        !rows.every(
          row =>
            eventId.test(row.event_id) ||
            (unpack(row).details.action === 'snapshot' &&
              row.reviewed_at === (pairs[0].includes(row.event_id) ? last : pause).reviewed_at),
        )
      )
        continue;
    } catch {
      continue;
    }
    [ordered[later], ordered[earlier]] = [ordered[earlier], ordered[later]];
  }
  return ordered;
}
