/** 安卓导入摘录历史还原：按桌面树形待办快照与移动日志逐项校验并写回历史表。 */
import { isDeepStrictEqual as same } from 'node:util';
import type { Repository } from '../database';
import { check, key, number, object, type Row, text } from './android-values';

interface ExcerptSnapshotRow {
  _pendingGrade?: unknown;
  _leech?: unknown;
  _push?: unknown;
  _localClear?: unknown;
  node_id?: unknown;
  folder_id?: unknown;
  enabled?: unknown;
  eligible?: unknown;
  buried_until?: unknown;
  reading_position?: unknown;
  postponed_at?: unknown;
  revision?: unknown;
  due_at?: unknown;
  interval_ms?: unknown;
  reps?: unknown;
  last_read_at?: unknown;
  todo?: unknown;
  source?: unknown;
  schedule?: unknown;
  details?: unknown;
  compensation?: unknown;
  localClear?: unknown;
  todoBefore?: unknown;
  todoAfter?: unknown;
}

// 桌面树形待办的原始快照与移动日志须逐项对应。不能从当前排程猜测撤销前状态。
export function restoreExcerptHistory(db: Repository, cards: Map<string, Row>, logs: Row[]) {
  const byCard = new Map<string, Row[]>();
  for (const log of logs) {
    const id = key(log.nodeId);
    if (!byCard.has(id)) byCard.set(id, []);
    byCard.get(id)!.push(log);
  }
  for (const [id, card] of cards) {
    if (card.readingExcerpt === undefined) continue;
    const proof = object(card.readingExcerpt);
    const pending = object(proof.pending);
    const history = proof.history === undefined ? [] : proof.history;
    const records = (byCard.get(id) ?? []).sort((a, b) => number(a.reviewedAt) - number(b.reviewedAt));
    check(
      Array.isArray(history) &&
        history.length <= records.length &&
        !card.readingPendingGrade === records.some(log => log.undoneAt == null),
    );
    let time = number(pending.triggeredAt);
    let previous: unknown;
    let waiting = true;
    for (const [i, log] of records.entries()) {
      if (i >= history.length) {
        // 安卓独立库只写评价日志。缺少桌面操作前快照时不能创建可撤销操作。
        check(log.source === undefined && log.undoneAt == null && (log.action === 'read' || log.action === 'later'));
        const at = number(log.reviewedAt, time + 1);
        const todo = object(log.todo),
          result = object(todo.result);
        check(same(todo.origin, card.readingOrigin) && result.priority === card.priority);
        const prior = records[i - 1];
        const baseline = prior && prior.undoneAt == null ? object(prior.todo).result : null;
        check(same(todo.baseline, baseline));
        const count = baseline && object(baseline).action === log.action ? number(object(baseline).count) + 1 : 1;
        check(result.count === count);
        const days = result.days;
        check(Array.isArray(days) && days.length === 11);
        const interval = Math.round(days[number(result.priority, 0, 10)] * 86400000);
        if (i === records.length - 1) {
          check(
            card.readingLastAt === at &&
              card.readingReps === count &&
              card.readingIntervalMs === interval &&
              card.readingDueAt === result.due,
          );
        }
        db.query(
          "INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?,?,?,?,'{}',?,NULL)",
        ).run(key(log.eventId), id, at, log.action, JSON.stringify({ todo }));
        time = at;
        continue;
      }
      const row = history[i];
      check(
        Array.isArray(row) &&
          row.length === (log.undoneAt == null ? 5 : 6) &&
          row[0] === log.eventId &&
          log.source === 'tree',
      );
      const event = key(row[0]),
        at = number(log.reviewedAt, time + 1);
      const parse = (raw: unknown): ExcerptSnapshotRow => object(JSON.parse(text(raw))) as ExcerptSnapshotRow;
      const before = parse(row[1]),
        after = parse(row[2]);
      const { todo, source, ...state } = after;
      const operation = (raw: unknown, expected: ExcerptSnapshotRow, p: unknown) => {
        const { _pendingGrade, _leech, _push, _localClear, ...rest } = parse(raw);
        check(
          _leech === false &&
            _localClear == null &&
            same(_pendingGrade, p) &&
            same(_push, expected) &&
            same(rest, expected),
        );
      };
      operation(row[3], before, waiting ? pending : null);
      operation(row[4], state, null);
      check(same(todo, log.todo) && source === log.source && same(object(todo).origin, card.readingOrigin));
      for (const s of [before, state]) {
        check(
          s.node_id === id &&
            s.folder_id === card.folderId &&
            s.enabled === 1 &&
            s.eligible === 1 &&
            s.buried_until === 0 &&
            s.reading_position === 0 &&
            s.postponed_at === 0 &&
            Object.keys(s).length === 12,
        );
        number(s.revision);
        number(s.due_at);
        number(s.interval_ms);
        number(s.reps);
      }
      if (i === 0)
        check(
          before.due_at === pending.dueAt &&
            before.interval_ms === pending.intervalMs &&
            before.reps === 0 &&
            before.last_read_at === null,
        );
      else check(same(before, previous));
      const result = object(object(todo).result);
      check(state.last_read_at === at && state.reps === result.count && state.revision === number(before.revision) + 1);
      db.query(
        'INSERT INTO hist.reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at) VALUES(?,?,?,?,?,?,?)',
      ).run(
        event,
        id,
        at,
        text(log.action),
        text(row[1]),
        text(row[2]),
        log.undoneAt == null ? null : number(log.undoneAt),
      );
      db.query(
        "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state,undone_at) VALUES(?,?,?,'reading',?,?,?,?)",
      ).run(
        event,
        'tree-reading:' + event,
        id,
        at,
        text(row[3]),
        text(row[4]),
        log.undoneAt == null ? null : number(log.undoneAt),
      );
      db.query("INSERT INTO sync_op_stream(kind,event_id) VALUES('reading',?)").run(event);
      let current = state;
      time = at;
      if (log.undoneAt != null) {
        const undo = row[5];
        check(Array.isArray(undo) && undo.length === 3 && /^schedule:[0-9a-f-]{36}$/.test(key(undo[0])));
        time = number(log.undoneAt, at);
        const schedule = (s: ExcerptSnapshotRow) => {
          const { enabled, due_at, interval_ms, reps, last_read_at } = s;
          return {
            reading: { enabled, due_at, interval_ms, reps, last_read_at },
            review: null,
            leech: false,
            hold: false,
            buried: false,
          };
        };
        const origin = card.readingOrigin;
        const payload = parse(undo[2]);
        const details = {
          action: 'undo',
          target: { id: event, kind: 'reading', at: time },
          ...(waiting ? { todoShift: { previous: { origin, pending: null }, next: { origin, pending } } } : {}),
          category: 'operation',
          operation: 'schedule',
        };
        check(
          same(parse(undo[1]), schedule(state)) &&
            same(parse(payload.schedule), schedule(before)) &&
            same(parse(payload.details), details) &&
            payload.compensation === true &&
            payload.localClear === null &&
            (waiting
              ? same(payload.todoBefore, [origin, null, null]) &&
                same(payload.todoAfter, [origin, null, pending]) &&
                Object.keys(payload).length === 6
              : Object.keys(payload).length === 4),
        );
        db.query(
          "INSERT INTO hist.study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,'sync-schedule-v1',?,'schedule',?,?,?)",
        ).run(key(undo[0]), id, time, text(undo[1]), text(undo[2]));
        db.query("INSERT INTO sync_op_stream(kind,event_id) VALUES('study',?)").run(key(undo[0]));
        current = { ...before, revision: number(state.revision) + 1 };
      } else waiting = false;
      previous = current;
      if (i === records.length - 1) {
        check(
          card.readingDueAt === current.due_at &&
            card.readingIntervalMs === current.interval_ms &&
            card.readingLastAt === current.last_read_at &&
            card.readingReps === current.reps,
        );
        db.query('UPDATE reading_state SET revision=? WHERE node_id=?').run(number(current.revision), id);
      }
    }
  }
}
