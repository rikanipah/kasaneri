/** 安卓导入扩展校验：核验阅读点事件账本与首次摘录排程凭据。 */
import { isDeepStrictEqual } from 'node:util';
import { pointEvidence } from '../../core/reading-point-evidence';
import type { Repository } from '../database';
import { check, key, number, object, type Row, text } from './android-values';

export function androidPointLedger(db: Repository, id: string, c: Row) {
  if (c.readingPointLedger === undefined) {
    check(!c.readingPointsProtected);
    return;
  }
  check(c.readingPointsProtected === true);
  const ledger = object(c.readingPointLedger);
  const { events, shown, document } = ledger;
  check(
    Object.keys(ledger).length === 3 &&
      Array.isArray(events) &&
      events.length <= 2048 &&
      Array.isArray(shown) &&
      shown.length <= 2048,
  );
  check(document === null || /^[0-9a-f]{64}$/.test(text(document)));
  const seen = new Map<string, string>();
  for (const row of events) {
    const event = pointEvidence.parse(id, row);
    check(isDeepStrictEqual(event, row) && !seen.has(event.event));
    seen.set(event.event, event.point);
  }
  const selected = new Set<string>();
  for (const version of shown) {
    const point = seen.get(text(version));
    check(point && !selected.has(point));
    selected.add(point);
  }
  db.setSetting(pointEvidence.historyKey(id), { events, shown, document });
}

/** 首摘待评价和已完成评价的记录共用同一份起始凭据。 */
export function androidExcerpt(db: Repository, id: string, c: Row, cards: Map<string, Row>) {
  if (c.readingExcerpt === undefined) {
    check(!c.readingPendingGrade);
    return;
  }
  const proof = object(c.readingExcerpt);
  const completed = c.readingPendingGrade === false;
  check(c.readingPendingGrade === !completed && c.readingEnabled === true && !c.readingBuriedUntil);
  if (!completed) check(c.readingReps === 0 && c.readingLastAt == null);
  const p = object(proof.pending);
  const event = key(proof.event),
    start = number(proof.start);
  const childId = key(p.childId),
    triggeredAt = number(p.triggeredAt, 1),
    dueAt = number(p.dueAt),
    intervalMs = number(p.intervalMs, 1);
  check(
    Object.keys(proof).length === 3 + Number(proof.history !== undefined) + Number(proof.additional !== undefined) &&
      Object.keys(p).length === 4 &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(event),
  );
  check(cards.get(childId)?.parentId === id);
  if (!completed) check(dueAt === c.readingDueAt && intervalMs === c.readingIntervalMs);
  const more = proof.additional === undefined ? [] : proof.additional;
  check(Array.isArray(more) && new Set(more).size === more.length);
  for (const other of more) {
    check(key(other) !== childId && cards.get(other)?.parentId === id);
    db.setSetting('creationUndoReading:' + other, { sourceId: id, first: childId });
  }
  check(intervalMs % 86400000 === 0 && intervalMs <= 3650 * 86400000 && dueAt <= 8640000000000000);
  // JSONObject 的键顺序不固定。与桌面新建首次摘录时的排程序列化顺序一致。
  const {
    read,
    later,
    sort,
    paused,
    pending: days,
  } = object(c.readingOrigin) as import('../../core/todo-cycle').TodoOrigin;
  const origin = { read, later, sort, paused, ...(days === undefined ? {} : { pending: days }) };
  check(origin.paused === false);
  const pending = { childId, triggeredAt, dueAt, intervalMs };
  const reading = { enabled: 1, due_at: start, interval_ms: 0, reps: 0, last_read_at: null };
  const before = { reading, review: null, leech: false, hold: false, buried: false };
  const after = { ...before, reading: { ...reading, due_at: dueAt, interval_ms: intervalMs } };
  const todoShift = { previous: { origin, pending: null }, next: { origin, pending } };
  const details = { action: 'queue', todoShift, category: 'todo', operation: 'excerpt-sync', excerptEvent: event };
  const payload = {
    schedule: JSON.stringify(after),
    details: JSON.stringify(details),
    localClear: null,
    compensation: true,
    todoBefore: [origin, null, null],
    todoAfter: [origin, null, pending],
  };
  if (!completed) db.setSetting('readingPendingGrade:' + id, pending);
  else db.query('DELETE FROM settings WHERE key=?').run('todoStartUnavailable:' + id);
  db.setSetting('creationUndoReading:' + childId, {
    sourceId: id,
    before: { ...reading, buried_until: 0, reading_position: 0 },
    excerptEvent: event,
    ...(proof.additional === undefined ? {} : { additional: more.length }),
  });
  db.setSetting('todoStart:' + id, { due: start, origin });
  const insert = db.query(
    "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,'schedule',?,?,?)",
  );
  insert.run(event, 'card-history-v1', id, triggeredAt, '{}', JSON.stringify({ operation: 'excerpt' }));
  insert.run('schedule:' + event, 'sync-schedule-v1', id, triggeredAt, JSON.stringify(before), JSON.stringify(payload));
  db.query("INSERT INTO sync_op_stream(kind,event_id) VALUES('study',?)").run('schedule:' + event);
}
