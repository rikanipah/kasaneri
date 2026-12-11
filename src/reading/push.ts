/** 解析继承优先级，计算阅读增长间隔及下次到期。 */
import type { DomainRepository } from '../data/database';
import type { StudySettings } from '../core/settings';
import { offsetStudyDayStart } from '../core/study-day';
import { resolveInheritedPushQueuePriority } from '../vendor/foliole/unifiedPushQueueRules';
import type { readSchedule } from '../sync/op-reducers';

type Row = Record<string, unknown>;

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
  return resolveInheritedPushQueuePriority(
    context.repository
      .path(id)
      .reverse()
      .map(node => node.priority),
    context.settings.defaultPriority as any,
  );
}

export function readingGrowth(context: PushContext, id: string): number {
  const priority = pushPriority(context, id) || context.settings.defaultPriority;
  return Math.round((GROWTH_MIN + ((priority - 1) * (GROWTH_MAX - GROWTH_MIN)) / 8) * 100) / 100;
}

export function pushSchedule(context: PushContext, id: string, row: Row, action: 'read' | 'later', now: number) {
  const settings = context.settings;
  if (action === 'later') {
    const dueAt = offsetStudyDayStart(now, settings.dayStartHour, Math.max(1, settings.readingLaterDays));
    return { dueAt, interval: Number(row.interval_ms), reps: Number(row.reps) };
  }
  const initial = settings.readingInitialDays * DAY;
  const reps = Number(row.reps);
  const previous = Number(row.interval_ms);

  const base = previous > 0 ? previous : DAY;
  const interval = Math.round(reps <= 0 ? initial : Math.max(initial, base * readingGrowth(context, id)));
  const dueAt =
    interval >= DAY
      ? offsetStudyDayStart(now, settings.dayStartHour, Math.max(1, Math.round(interval / DAY)))
      : now + interval;
  return { dueAt, interval, reps: reps + 1 };
}
