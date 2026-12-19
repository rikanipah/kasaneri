/** 待办切换随排程事件携带源端参数及首摘事实，不复制本地撤销权限。 */
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import type { Repository } from '../../core/model';
import { t } from '../../core/i18n';
import type { TodoOrigin } from '../../core/todo-cycle';
import { deleteSetting, removeTodoSetting } from '../store';
import { sameSchedule, type Schedule } from './schedule-state';
import { validOrigin } from './todo-start';

type Pending = { childId: string; triggeredAt: number; dueAt: number; intervalMs: number };
export type TodoSnapshot = { origin: TodoOrigin | null; pending: Pending | null };
export type TodoShift = { previous: TodoSnapshot; next: TodoSnapshot };

/** 按同一笔首摘构造反向事件编号，即使撤销先到，迟到的首摘也不再生效。 */
export function excerptUndoId(id: string, pending: Pending | null) {
  if (!pending) return;
  const { childId, triggeredAt, dueAt, intervalMs } = pending;
  return (
    'schedule:' +
    createHash('sha256')
      .update(JSON.stringify(['excerpt-undo-v1', id, childId, triggeredAt, dueAt, intervalMs]))
      .digest('hex')
  );
}

export const todoFields = ['todoOrigin', 'todoAdjustment', 'readingPendingGrade'] as const;
export function takeTodoSnapshot(
  db: { getSetting(key: `${(typeof todoFields)[number]}:${string}`): unknown },
  id: string,
) {
  return todoFields.map(field => db.getSetting(`${field}:${id}`) ?? null);
}
export function clearTodoExtras(db: Repository, id: string) {
  removeTodoSetting(db, id, 'todoAdjustment');
  removeTodoSetting(db, id, 'readingPendingGrade');
}

export function todoSnapshot(
  db: { getSetting(key: `todoOrigin:${string}` | `readingPendingGrade:${string}`): unknown },
  id: string,
): TodoSnapshot {
  return {
    origin: (db.getSetting(`todoOrigin:${id}`) as TodoOrigin | null) ?? null,
    pending: (db.getSetting(`readingPendingGrade:${id}`) as Pending | null) ?? null,
  };
}

export function todoShift(
  db: Pick<Repository, 'ascendingTodoPriority'> & Parameters<typeof todoSnapshot>[0],
  id: string,
  previous?: unknown[],
) {
  if (!db.ascendingTodoPriority || !previous) return;
  const start = { origin: previous[0] as TodoOrigin | null, pending: previous[2] as Pending | null };
  return { previous: start, next: todoSnapshot(db, id) };
}

function valid(value: TodoSnapshot, state: Schedule) {
  if (!value || !(value.origin === null || validOrigin(value.origin))) return false;
  const p = value.pending;
  if (p === null) return true;
  return (
    !!p &&
    typeof p.childId === 'string' &&
    !!p.childId &&
    Object.keys(p).every(k => ['childId', 'triggeredAt', 'dueAt', 'intervalMs'].includes(k)) &&
    [p.triggeredAt, p.dueAt, p.intervalMs].every(Number.isSafeInteger) &&
    Math.abs(p.dueAt) <= 8640000000000000 &&
    p.triggeredAt > 0 &&
    p.intervalMs >= 86400000 &&
    p.intervalMs <= 3650 * 86400000 &&
    p.intervalMs % 86400000 === 0 &&
    state.reading.due_at === p.dueAt &&
    state.reading.interval_ms === p.intervalMs &&
    state.reading.reps === 0
  );
}

export function assertTodoShift(shift: TodoShift, before: Schedule, after: Schedule) {
  if (!shift || !valid(shift.previous, before) || !valid(shift.next, after)) throw Error(t('同步中的排程状态无效。'));
}

export function writeTodoShift(
  db: Parameters<
    typeof deleteSetting<`${'todoStartUnavailable' | 'todoOrigin' | 'readingPendingGrade'}:${string}`>
  >[0] & {
    setSetting(key: `todoOrigin:${string}`, value: TodoOrigin): void;
    setSetting(key: `readingPendingGrade:${string}`, value: Pending): void;
  },
  id: string,
  shift: TodoShift,
) {
  const { origin, pending } = shift.next;
  if (origin) {
    db.setSetting(`todoOrigin:${id}`, origin);
    deleteSetting(db, `todoStartUnavailable:${id}`);
  } else removeTodoSetting(db, id, 'todoOrigin');
  if (pending) db.setSetting(`readingPendingGrade:${id}`, pending);
  else removeTodoSetting(db, id, 'readingPendingGrade');
}

/** 两端到期日相同也可能来自不同子卡，旧选择不能覆盖后续的新一轮制卡。 */
export function matchesTodoSide(
  db: Parameters<typeof todoSnapshot>[0],
  id: string,
  current: Schedule,
  shift: TodoShift,
  side: Schedule,
) {
  return current.reading.due_at === side.reading.due_at && isDeepStrictEqual(todoSnapshot(db, id), shift.next);
}

export function compatibleShift(
  db: Parameters<typeof todoSnapshot>[0],
  id: string,
  shift: TodoShift,
  current: Schedule,
  before: Schedule,
  after: Schedule,
) {
  const snapshot = todoSnapshot(db, id);
  return (
    (sameSchedule(current, before) &&
      isDeepStrictEqual(snapshot, shift.previous) &&
      current.reading.due_at === before.reading.due_at) ||
    (sameSchedule(current, after) &&
      isDeepStrictEqual(snapshot, shift.next) &&
      current.reading.due_at === after.reading.due_at)
  );
}

export function settlePending(db: Repository, id: string, lastReadAt: number) {
  if (!db.ascendingTodoPriority) return;
  const pending = db.getSetting('readingPendingGrade:' + id) as Pending | null;
  if (pending && pending.triggeredAt <= lastReadAt) removeTodoSetting(db, id, 'readingPendingGrade');
}
