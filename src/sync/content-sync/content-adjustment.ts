/** 优先度换档只作用于生成该周期的同一评价。两条同步流到达顺序互不依赖。 */
import { createHash } from 'node:crypto';
import type { CardContent, Repository } from '../../core/model';
import type { TodoCycle } from '../../core/todo-cycle';
import { isDirtyNode, readLocalVersionRow, readPendingSyncOps, readReadingState } from '../store';

type Adjustment = NonNullable<CardContent['todoAdjustment']>;
type Saved = { event: string; cycle: TodoCycle };
const digest = (state: string) => createHash('sha256').update(state).digest('hex');

export function canonicalAdjustment({ event, digest, at, priority, anchor, progress, due }: Adjustment): Adjustment {
  return { event, digest, at, priority, anchor, progress, due };
}

export function validAdjustment(value: CardContent): boolean {
  const a = value.todoAdjustment;
  if (a === undefined) return true;
  return (
    !!a &&
    value.kind !== 'folder' &&
    value.priorityScale === 'ascending-v1' &&
    typeof a.event === 'string' &&
    a.event.length > 0 &&
    a.event.length <= 512 &&
    typeof a.digest === 'string' &&
    /^[a-f0-9]{64}$/.test(a.digest) &&
    a.priority === value.priority &&
    [a.at, a.due, a.anchor].every(Number.isSafeInteger) &&
    a.at > 0 &&
    a.anchor >= a.at &&
    a.due >= a.anchor - 2 * 86400000 &&
    a.due <= 8640000000000000 &&
    Number.isFinite(a.progress) &&
    a.progress >= 0 &&
    a.progress <= 1
  );
}

type AdjustmentReader = Readonly<Pick<Repository, 'ascendingTodoPriority' | 'getSetting'>> &
  Parameters<typeof readReadingState>[0] & {
    readonly reading: Pick<Repository['reading'], 'lastTodoEvent'>;
  };
type AdjustmentWriter = AdjustmentReader & Pick<Repository, 'getNode' | 'setSetting'> & {
  readonly reading: Pick<Repository['reading'], 'retimeTodo'>;
};
type AdjustmentTransaction = AdjustmentWriter & Pick<Repository, 'transaction'> &
  Parameters<typeof readPendingSyncOps>[0] &
  Parameters<typeof isDirtyNode>[0] &
  Parameters<typeof readLocalVersionRow>[0];

export function captureAdjustment(db: AdjustmentReader, id: string, priority: number | null) {
  if (!db.ascendingTodoPriority) return;
  const saved = db.getSetting('todoAdjustment:' + id) as Saved | null;
  if (!saved?.cycle || saved.cycle.priority !== priority) return;
  const { at, anchor, progress, due } = saved.cycle;
  const state = readReadingState(db, id);
  if (!state?.enabled || state.last_read_at !== at || state.due_at !== due) return;
  const entry = db.reading.lastTodoEvent(id, at);
  if (!entry || entry.event_id !== saved.event) return;
  return {
    todoAdjustment: {
      event: saved.event,
      digest: digest(entry.after_state),
      at,
      priority: saved.cycle.priority,
      anchor,
      progress,
      due,
    },
  };
}

export function applyAdjustment(db: AdjustmentWriter, id: string, value: CardContent) {
  const a = value.todoAdjustment;
  if (!db.ascendingTodoPriority || !a || !validAdjustment(value) || db.getNode(id)?.priority !== a.priority) return;
  const state = readReadingState(db, id);
  if (!state?.enabled || !state.reps || state.last_read_at !== a.at) return;
  const log = db.reading.lastTodoEvent(id, a.at);
  if (!log || log.event_id !== a.event || digest(log.after_state) !== a.digest) return;
  let original: TodoCycle | undefined;
  let actualDue: number;
  try {
    const savedState = JSON.parse(log.after_state);
    original = savedState?.todo?.result;
    actualDue = savedState?.due_at ?? original?.due;
  } catch {
    return;
  }
  if (
    !original ||
    original.at !== a.at ||
    original.count !== state.reps ||
    !Array.isArray(original.days) ||
    original.days.length !== 11 ||
    !original.days.every(d => Number.isFinite(d) && d > 0)
  )
    return;
  const key = 'todoAdjustment:' + id;
  const saved = db.getSetting(key) as Saved | null;
  const prior = saved?.event === a.event ? saved.cycle : undefined;
  // 评价后的实际日期可因轻松日和抖动不同于算法到期日。仅匹配同一条评价实际写入的日期。
  if (state.due_at !== actualDue && state.due_at !== prior?.due) return;
  const interval = Math.round(original.days[a.priority]! * 86400000);
  if (!Number.isSafeInteger(interval)) return;
  const cycle = { ...original, anchor: a.anchor, progress: a.progress, due: a.due, priority: a.priority };
  if (
    state.due_at === a.due &&
    state.interval_ms === interval &&
    prior?.priority === a.priority &&
    prior.anchor === a.anchor &&
    prior.progress === a.progress &&
    prior.due === a.due
  )
    return;
  db.setSetting(key, { event: a.event, cycle });
  db.reading.retimeTodo(id, a.due, interval);
}

// 先到的内容版本本身就是重试依据，不另设永久等待队列，不处理本地尚未保存的修改。
export function reconcileAdjustments<T>(
  db: AdjustmentTransaction,
  apply: () => T,
  incoming?: readonly { kind: string; nodeId: string }[],
): T {
  if (!db.ascendingTodoPriority) return apply();
  return db.transaction(() => {
    const ops =
      incoming ?? readPendingSyncOps(db).map(row => JSON.parse(row.value) as { kind: string; nodeId: string });
    const result = apply();
    const seen = new Set<string>();
    for (const op of ops) {
      if (op?.kind !== 'reading' || typeof op.nodeId !== 'string' || seen.has(op.nodeId)) continue;
      seen.add(op.nodeId);
      if (isDirtyNode(db, op.nodeId)) continue;
      const row = readLocalVersionRow(db, op.nodeId);
      const value = row && (JSON.parse(row.value) as CardContent | null);
      if (value?.todoAdjustment) applyAdjustment(db, op.nodeId, value);
    }
    return result;
  });
}
