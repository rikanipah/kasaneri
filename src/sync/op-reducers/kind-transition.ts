/** 复习检测卡转回待办。只接受与源端转型前完全一致的学习基线，撤销只能还原本机留存的原值。 */
import { createHash, randomUUID } from 'node:crypto';
import type { CardContent, NodeKind, Repository } from '../../core/model';
import type { TodoOrigin } from '../../core/todo-cycle';
import { removeTodoSetting, writeReadingSchedule, setReviewEnabled, deleteSetting } from '../store';
import { clearTodoExtras, localClearId, readSchedule, takeTodoSnapshot, type Schedule } from './study-changes';

type Evidence = NonNullable<CardContent['kindTransition']>;
type Receipt = { event: string; reading: Schedule['reading']; todo: unknown[] };
const marker = (id: string) => `kindTransition:${id}` as const;
const receipt = (id: string) => 'kindPrior:' + id;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const validHash = (s: string) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);

export function bindTransition(versionId: string, value: Evidence): Evidence {
  const { event, before, after, due, reverse, origin } = value;
  const data = { event, before, after, due, reverse, origin };
  return { ...data, checksum: hash(['kind-v1', versionId, data]) };
}

export function validTransition(versionId: string, value: CardContent) {
  const edge = value.kindTransition;
  if (edge === undefined) return true;
  const o = edge?.origin;
  return (
    !!edge &&
    !!o &&
    typeof o === 'object' &&
    typeof o.paused === 'boolean' &&
    !o.paused &&
    Object.keys(o).every(k => ['read', 'later', 'sort', 'paused', 'pending'].includes(k)) &&
    [o.read, o.later, o.sort].every(n => Number.isFinite(n) && n >= 1 && n <= 36500) &&
    (o.pending === undefined || (Number.isInteger(o.pending) && o.pending >= 1 && o.pending <= 3650)) &&
    value.kind !== 'folder' &&
    value.priorityScale === 'ascending-v1' &&
    edge.reverse === (value.kind === 'cloze') &&
    typeof edge.event === 'string' &&
    /^[a-f0-9-]{36}$/.test(edge.event) &&
    validHash(edge.before) &&
    validHash(edge.after) &&
    Number.isSafeInteger(edge.due) &&
    Math.abs(edge.due) <= 8640000000000000 &&
    bindTransition(versionId, edge).checksum === edge.checksum
  );
}

function basis(db: Parameters<typeof localClearId>[0], id: string, schedule: Schedule, todo: unknown[]) {
  return hash([id, localClearId(db, id), schedule, todo]);
}

export function noteReviewExit(db: Repository, id: string, before: Schedule, prior: unknown[], origin: TodoOrigin) {
  const current = readSchedule(db, id)!;
  const edge: Evidence = {
    event: randomUUID(),
    before: basis(db, id, before, prior),
    after: basis(db, id, current, takeTodoSnapshot(db, id)),
    due: current.reading.due_at,
    origin,
    reverse: false,
    checksum: '',
  };
  db.setSetting(marker(id), edge);
  deleteSetting(db, receipt(id));
}

export function noteExitUndo(db: Repository, id: string) {
  const edge = db.getSetting(marker(id)) as Evidence | null;
  if (edge && !edge.reverse) db.setSetting(marker(id), { ...edge, reverse: true });
}

export function forgetTransition(db: Repository, id: string) {
  deleteSetting(db, marker(id));
  deleteSetting(db, receipt(id));
}

type TransitionReader = {
  readonly ascendingTodoPriority: boolean;
  getSetting(key: ReturnType<typeof marker>): unknown;
};
export function captureTransition(db: TransitionReader, id: string, kind: NodeKind) {
  if (!db.ascendingTodoPriority || kind === 'folder') return;
  const edge = db.getSetting(marker(id)) as Evidence | null;
  if (edge && edge.reverse === (kind === 'cloze')) return { kindTransition: edge };
}

/** 返回 false 时保留原卡并沿用结构冲突入口，回调只允许在写节点的同一事务内执行。 */
export function planKindTransition(
  db: Repository,
  id: string,
  previous: NodeKind | undefined,
  content: CardContent,
): false | undefined | (() => void) {
  if (!db.ascendingTodoPriority || !previous || (previous === 'cloze') === (content.kind === 'cloze')) return;
  const current = readSchedule(db, id);
  const edge = content.kindTransition;
  if (!edge) {
    if (current?.review?.enabled && !current.hold) return false;
    return () => forgetTransition(db, id);
  }
  if (!current?.review || current.hold) return false;
  const todo = takeTodoSnapshot(db, id);
  const local = basis(db, id, current, todo);
  if (local !== (edge.reverse ? edge.after : edge.before)) return false;
  if (edge.reverse) {
    const saved = db.getSetting(receipt(id)) as Receipt | null;
    if (!saved || saved.event !== edge.event || current.review.enabled) return false;
    const restored = { ...current, reading: saved.reading, review: { ...current.review, enabled: 1 } };
    if (basis(db, id, restored, saved.todo) !== edge.before) return false;
    return () => {
      const r = saved.reading;
      setReviewEnabled(db, id, 1);
      writeReadingSchedule(db, id, r.enabled, r.due_at, r.interval_ms, r.reps, r.last_read_at);
      (['todoOrigin', 'todoAdjustment', 'readingPendingGrade'] as const).forEach((key, i) => {
        if (saved.todo[i] == null) removeTodoSetting(db, id, key);
        else db.setSetting(key + ':' + id, saved.todo[i]);
      });
      db.setSetting(marker(id), edge);
      deleteSetting(db, receipt(id));
    };
  }
  if (!current.review.enabled) return false;
  const reading = { enabled: 1, due_at: edge.due, interval_ms: 0, reps: 0, last_read_at: null };
  const next = { ...current, reading, review: { ...current.review, enabled: 0 } };
  if (basis(db, id, next, [edge.origin, null, null]) !== edge.after) return false;
  return () => {
    db.setSetting(receipt(id), { event: edge.event, reading: current.reading, todo });
    clearTodoExtras(db, id);
    writeReadingSchedule(db, id, 1, edge.due, 0, 0, null);
    db.setSetting('todoOrigin:' + id, edge.origin);
    db.setSetting(marker(id), edge);
  };
}
