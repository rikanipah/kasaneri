/** 解析继承优先级，计算阅读增长间隔及下次到期。 */
import { readTodoSchedule } from './schedule';
import type { DomainRepository } from '../core/model';
import type { StudySettings } from '../core/settings';
import { offsetStudyDayStart } from '../core/study-day';
import { resolveReadingReadInterval } from '../core/study-interval';
import { clampPriority, inheritPriority } from '../core/priority-queue';
import type { readSchedule } from '../sync/op-reducers';

type Row = { last_read_at?: number | null; due_at?: number; interval_ms: number; reps: number };

export interface PushSyncPort {
  appendReadingOp: (eventId: string) => void;
  readSchedule: (id: string) => ReturnType<typeof readSchedule>;
  recordTagChange: (
    id: string,
    at: number,
    before: NonNullable<ReturnType<typeof readSchedule>>,
    after: NonNullable<ReturnType<typeof readSchedule>>,
  ) => void;
}

export interface PushContext {
  repository: DomainRepository;
  settings: StudySettings;
  sync?: PushSyncPort;
}

export const GROWTH_MIN = 1.1;
export const GROWTH_MAX = 1.5;
const DAY = 86400000;

export function pushPriority(context: PushContext, id: string): number {
  if (context.repository.ascendingTodoPriority) return context.repository.getNode(id)?.priority ?? 5;
  return inheritPriority(
    context.repository
      .path(id)
      .reverse()
      .map(node => node.priority),
    clampPriority(context.settings.defaultPriority),
  );
}

export function readingGrowth(context: PushContext, id: string): number {
  const priority = pushPriority(context, id) || context.settings.defaultPriority;
  return Math.round((GROWTH_MIN + ((priority - 1) * (GROWTH_MAX - GROWTH_MIN)) / 8) * 100) / 100;
}

export function pushSchedule(context: PushContext, id: string, row: Row, action: 'read' | 'later', now: number) {
  if (context.repository.ascendingTodoPriority)
    return readTodoSchedule(context, id, row, action, now, pushPriority(context, id));
  const settings = context.settings;
  if (action === 'later') {
    // 稍后暂按固定延期落定实际到期日；保留 interval_ms 供后续读完增长。
    const dueAt = offsetStudyDayStart(now, settings.dayStartHour, Math.max(1, settings.readingLaterDays));
    return { dueAt, interval: Number(row.interval_ms), reps: Number(row.reps) };
  }
  const initial = settings.readingInitialDays * DAY;
  const reps = Number(row.reps);
  const previous = Number(row.interval_ms);

  const base = previous > 0 ? previous : DAY;
  // 算法间隔保留未取整小数天供后续增长；实际到期日四舍五入到整数学习日、最短 1 天，新卡首次等待可为 0 天。
  const algorithmIntervalMs = Math.round(reps <= 0 ? initial : Math.max(initial, base * readingGrowth(context, id)));
  const layers = resolveReadingReadInterval(now, settings.dayStartHour, algorithmIntervalMs);
  return { dueAt: layers.actual.actualDueAt, interval: algorithmIntervalMs, reps: reps + 1 };
}
