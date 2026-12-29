/** 待办连续评价的按期增长、精确进度和跨学习日换算（由共享 Rust 核心 kn-domain 统一实现）。 */
import { callRustDomain } from './rust-core';
import type { StudySettings } from './settings';
import { hostTimeZone } from './study-day';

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
  return callRustDomain<number>('todoPendingDays', {
    value: typeof value === 'number' && Number.isFinite(value) ? value : null,
  });
}

export function todoOrigin(
  settings: Readonly<
    Pick<StudySettings, 'readingPendingDays' | 'readingInitialDays' | 'readingLaterDays' | 'newCardSortBaseDays'>
  >,
  paused = false,
): TodoOrigin {
  return callRustDomain<TodoOrigin>('todoOrigin', {
    readingInitialDays: settings.readingInitialDays,
    readingLaterDays: settings.readingLaterDays,
    newCardSortBaseDays: settings.newCardSortBaseDays,
    readingPendingDays:
      typeof settings.readingPendingDays === 'number' && Number.isFinite(settings.readingPendingDays)
        ? settings.readingPendingDays
        : null,
    paused,
  });
}

// 调优先度只改变尚未到期的剩余部分。保留小数进度，连续换档不反推已取整的日期。
export function retimeTodo(cycle: TodoCycle, priority: number, now: number, hour: number): TodoCycle {
  if (cycle.priority === priority || now >= cycle.due) return cycle;
  return callRustDomain<TodoCycle>('retimeTodo', {
    cycle,
    priority,
    nowMs: Math.trunc(now),
    hour: Math.max(0, Math.min(23, Math.trunc(hour))),
    tz: hostTimeZone(),
  });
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
  if (!Number.isSafeInteger(now) || Math.abs(now) > 8.64e15) {
    throw new RangeError('Invalid study date');
  }
  try {
    return callRustDomain<TodoEvaluation>('evaluateTodo', {
      // 旧快照/数据库可能把 paused 存成 0/1，Rust 侧要求严格布尔。
      origin: { ...origin, paused: Boolean(origin.paused) },
      previous,
      action,
      priority,
      nowMs: Math.trunc(now),
      hour: Math.max(0, Math.min(23, Math.trunc(hour))),
      tz: hostTimeZone(),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('Invalid study date') || msg.includes('日期偏移')) {
      throw new RangeError('Invalid study date');
    }
    throw err;
  }
}
