/** 同一次批量操作共用 UTC 学习日与待办起点。 */
import { callRustDomain } from '../../core/rust-core';
import type { todoOrigin } from '../../core/todo-cycle';
import type { Schedule } from '../../sync/op-reducers';
import type { LifecycleEnv } from './env';

export type ResetDefaults = {
  reading: NonNullable<Schedule['reading']>;
  reviewing: NonNullable<Schedule['reading']>;
  origin: ReturnType<typeof todoOrigin>;
  pausedOrigin: ReturnType<typeof todoOrigin>;
};

export function resetDefaults(ctx: LifecycleEnv, now: number) {
  const {
    dayStartHour,
    newCardWaitDays,
    readingInitialDays,
    readingLaterDays,
    newCardSortBaseDays,
    readingPendingDays,
  } = ctx.pool.getSettings();
  return callRustDomain<ResetDefaults>('lifecyclePlan', {
    op: 'todoResetDefaults',
    now,
    tz: 'UTC',
    settings: {
      dayStartHour,
      newCardWaitDays,
      readingInitialDays,
      readingLaterDays,
      newCardSortBaseDays,
      readingPendingDays,
    },
  });
}
