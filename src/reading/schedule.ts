/** 从最近一条未撤销的评价恢复周期，不把历史次数当作连续次数。 */
import type { DomainRepository } from '../core/model';
import { actualTodoDue, type ActualDueContext } from './actual-due';
import {
  evaluateTodo,
  retimeTodo,
  todoOrigin,
  type TodoCycle,
  type TodoEvaluation,
  type TodoOrigin,
  type TodoAction,
} from '../core/todo-cycle';

type HistoryReader = {
  readonly repository: {
    readonly reading: Readonly<Pick<DomainRepository['reading'], 'lastTodoEvent'>>;
    getSetting(key: `todoAdjustment:${string}`): unknown;
  };
};

export type TodoScheduleContext = HistoryReader &
  ActualDueContext & {
    readonly repository: { getSetting(key: `todoOrigin:${string}`): unknown };
    readonly settings: Parameters<typeof todoOrigin>[0];
  };

export type PriorityPlanContext = HistoryReader & {
  readonly repository: {
    readonly ascendingTodoPriority: boolean;
  };
  readonly settings: { readonly dayStartHour: number };
};

export type PriorityChangeContext = PriorityPlanContext & {
  readonly repository: {
    readonly reading: Readonly<Pick<DomainRepository['reading'], 'retimeTodo'>>;
    setSetting(key: `todoAdjustment:${string}`, value: { event: string; cycle: TodoCycle }): void;
  };
};

export interface TodoPriorityPlan {
  readonly event: string;
  readonly cycle: TodoCycle;
  readonly dueAt: number;
  readonly intervalMs: number;
}

type Row = Readonly<{
  last_read_at?: number | null;
  reps: number;
  due_at?: number;
  enabled?: number;
  eligible?: number;
  interval_ms?: number;
}>;
function valid(c: TodoCycle) {
  return (
    c &&
    (c.action === 'read' || c.action === 'later') &&
    Number.isSafeInteger(c.count) &&
    c.count > 0 &&
    Number.isSafeInteger(c.priority) &&
    c.priority >= 0 &&
    c.priority <= 10 &&
    Number.isSafeInteger(c.anchor) &&
    Number.isSafeInteger(c.at) &&
    Number.isSafeInteger(c.due) &&
    Number.isFinite(c.progress) &&
    c.progress >= 0 &&
    c.progress <= 1 &&
    Array.isArray(c.days) &&
    c.days.length === 11 &&
    c.days.every(v => Number.isFinite(v) && v > 0)
  );
}
function current({ repository }: HistoryReader, id: string, row: Row) {
  if (!row.reps || row.last_read_at == null) return null;
  const entry = repository.reading.lastTodoEvent(id, row.last_read_at);
  if (!entry) return null;
  let prev: TodoEvaluation | undefined;
  try {
    prev = JSON.parse(entry.after_state)?.todo;
  } catch {
    return null;
  }
  if (
    !prev ||
    prev.version !== 1 ||
    !valid(prev.result) ||
    prev.result.at !== row.last_read_at ||
    prev.result.count !== row.reps ||
    (prev.baseline !== null && !valid(prev.baseline)) ||
    !prev.origin ||
    ![prev.origin.read, prev.origin.later].every(n => Number.isFinite(n) && n > 0)
  )
    return null;
  const adjust = repository.getSetting(`todoAdjustment:${id}`) as {
    event: string;
    cycle: TodoCycle;
  } | null;
  if (adjust?.event === entry.event_id && valid(adjust.cycle) && adjust.cycle.at === row.last_read_at)
    prev.result = adjust.cycle;
  return { event: entry.event_id, prev };
}

export function readTodoSchedule(
  context: TodoScheduleContext,
  id: string,
  row: Row,
  action: TodoAction,
  now: number,
  priority: number,
) {
  const prev = current(context, id, row)?.prev ?? null;
  const origin =
    prev?.origin ??
    (context.repository.getSetting(`todoOrigin:${id}`) as TodoOrigin | null) ??
    todoOrigin(context.settings);
  const todo = evaluateTodo(origin, prev, action, priority, now, context.settings.dayStartHour);
  return {
    dueAt: actualTodoDue(context, id, todo.result),
    interval: Math.round(todo.result.days[priority]! * 86400000),
    reps: todo.result.count,
    todo,
  };
}

/** 只读规划优先度换档结果：仅在未来到期且最近评价有效并确有变化时返回待写计划。 */
export function planTodoPriorityChange(
  context: PriorityPlanContext,
  id: string,
  row: Row | undefined,
  priority: number,
  now: number,
): TodoPriorityPlan | null {
  if (
    !row ||
    row.enabled === 0 ||
    row.eligible === 0 ||
    !context.repository.ascendingTodoPriority ||
    !row.due_at ||
    row.due_at <= now
  )
    return null;
  const prior = current(context, id, row);
  if (!prior) return null;
  const cycle = retimeTodo(prior.prev.result, priority, now, context.settings.dayStartHour);
  if (cycle === prior.prev.result) return null;
  return {
    event: prior.event,
    cycle,
    dueAt: cycle.due,
    intervalMs: Math.round(cycle.days[priority]! * 86400000),
  };
}

/** 写入优先度换档结果与新到期时间；调用方须在单一数据库事务内执行以防半份调整。 */
export function changeTodoPriority(
  context: PriorityChangeContext,
  id: string,
  row: Row | undefined,
  priority: number,
  now: number,
) {
  const plan = planTodoPriorityChange(context, id, row, priority, now);
  if (!plan || !row) return;
  const restore = JSON.stringify({
    due: row.due_at,
    interval: row.interval_ms,
    last: row.last_read_at,
    reps: row.reps,
    previous: context.repository.getSetting(`todoAdjustment:${id}`) ?? null,
    plan,
  });
  context.repository.setSetting(`todoAdjustment:${id}`, {
    event: plan.event,
    cycle: plan.cycle,
  });
  context.repository.reading.retimeTodo(id, plan.dueAt, plan.intervalMs);
  return restore;
}
