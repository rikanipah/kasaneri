/** 待办连续评价的按期增长、精确进度和跨学习日换算。 */
import type { StudySettings } from './settings';
import { offsetStudyDayStart, studyDayInterval } from './study-day';

export type TodoAction = 'read' | 'later';
export interface TodoOrigin {
  read: number;
  later: number;
  sort: number;
  paused: boolean;
  /** 旧版与默认一天均省略此字段，保留快照的原始结构供撤销和同步核对。 */
  pending?: number;
}
export interface TodoCycle {
  action: TodoAction;
  count: number;
  at: number;
  due: number;
  priority: number;
  days: number[];
  progress: number;
  anchor: number;
}
export interface TodoEvaluation {
  version: 1;
  origin: TodoOrigin;
  baseline: TodoCycle | null;
  result: TodoCycle;
}

export function pendingDays(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 3650 ? value : 1;
}

export function todoOrigin(
  settings: Readonly<
    Pick<StudySettings, 'readingPendingDays' | 'readingInitialDays' | 'readingLaterDays' | 'newCardSortBaseDays'>
  >,
  paused = false,
): TodoOrigin {
  const pending = pendingDays(settings.readingPendingDays);
  return {
    read: Math.max(1, settings.readingInitialDays),
    later: Math.max(1, settings.readingLaterDays),
    sort: Math.max(1, Math.round(settings.newCardSortBaseDays)),
    paused,
    ...(pending === 1 ? {} : { pending }),
  };
}

function factor(priority: number, count: number) {
  const x = count - 1,
    u = 1 - priority / 10,
    c = 2 ** (2 * u);
  return {
    read: 1 + 0.85 * x + 0.0175 * x ** 2.6 + (0.025 * u + 0.01 * u * u) * x ** 3,
    cap: 1 + c,
    hazard: (0.36 * x ** 1.16) / c ** 0.8,
  };
}

// 比例运算可能让恰好半天的结果略小于半整数。用完整间隔估算消减误差，仅在落日时补偿。
function roundDays(value: number, scale = value) {
  return Math.round(value + 8 * Number.EPSILON * Math.max(1, scale));
}
function full(cycle: TodoCycle, priority = cycle.priority) {
  return Math.max(1, roundDays(cycle.days[priority]!));
}
function progressAt(cycle: TodoCycle, now: number, hour: number) {
  if (now >= cycle.due) return 1;
  return Math.min(1, Math.max(0, cycle.progress + studyDayInterval(cycle.anchor, now, hour) / full(cycle)));
}

// 调优先度只改变尚未到期的剩余部分。保留小数进度，连续换档不反推已取整的日期。
export function retimeTodo(cycle: TodoCycle, priority: number, now: number, hour: number): TodoCycle {
  if (cycle.priority === priority || now >= cycle.due) return cycle;
  const progress = progressAt(cycle, now, hour);
  const duration = full(cycle, priority);
  const due = offsetStudyDayStart(now, hour, roundDays((1 - progress) * duration, duration));
  return { ...cycle, anchor: now, progress, priority, due };
}

// 每个档位都沿用相同的提前比例和已发生的逾期天数。换档无需扫描或重写旧事件。
export function evaluateTodo(
  origin: TodoOrigin,
  previous: TodoEvaluation | null,
  action: TodoAction,
  priority: number,
  now: number,
  hour: number,
): TodoEvaluation {
  const baseline =
    previous && studyDayInterval(previous.result.at, now, hour) === 0 ? previous.baseline : (previous?.result ?? null);
  const prior = baseline?.action === action ? baseline : null;
  const count = prior ? prior.count + 1 : 1;
  const progress = prior ? progressAt(prior, now, hour) : 1;
  const overdue = prior ? Math.max(0, studyDayInterval(prior.due, now, hour)) : 0;
  const days = Array.from({ length: 11 }, (_, p) => {
    if (!prior) return origin[action];
    const a = factor(p, count - 1),
      b = factor(p, count);
    const last = prior.days[p]!;
    const limit = origin.later * b.cap;
    const normal =
      action === 'read'
        ? ((overdue ? full(prior, p) + overdue : last) * b.read) / a.read
        : limit - (limit - last) * Math.exp(a.hazard - b.hazard);
    return normal * progress;
  });
  const due = offsetStudyDayStart(now, hour, Math.max(1, roundDays(days[priority]!)));
  if (!Number.isSafeInteger(due)) throw new RangeError('Invalid study date');
  return {
    version: 1,
    origin,
    baseline,
    result: { action, count, at: now, due, priority, days, progress: 0, anchor: now },
  };
}
