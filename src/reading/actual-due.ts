/** 待办只在评价落日时选择实际日期，不改动算法周期或已经到期的任务。 */
import { callRustDomain } from '../core/rust-core';
import type { TodoCycle } from '../core/todo-cycle';
import type { DomainRepository } from '../core/model';
import type { StudySettings } from '../core/settings';

export interface ActualDueContext {
  readonly repository: { readonly reading: Readonly<Pick<DomainRepository['reading'], 'readingLoads'>> };
  readonly settings: Readonly<Pick<StudySettings, 'dayStartHour' | 'readingFuzz' | 'shareEasyDays'>> & {
    readonly easyDays: readonly number[];
    readonly readingEasyDays: readonly number[];
  };
}

export function actualTodoDue(
  { settings, repository }: ActualDueContext,
  id: string,
  cycle: Readonly<Pick<TodoCycle, 'at' | 'due' | 'priority' | 'action' | 'count'>> & {
    readonly days: readonly number[];
  },
): number {
  const { at, due, priority, days, action, count } = cycle;
  const input = {
    id,
    action,
    count,
    at,
    due,
    interval: days[priority],
    hour: settings.dayStartHour,
    fuzz: settings.readingFuzz,
    capacity: settings.shareEasyDays ? settings.easyDays : settings.readingEasyDays,
  };
  const plan = callRustDomain<{ due: number } | { start: number; end: number }>('todoDuePlan', { input });
  if ('due' in plan) return plan.due;
  const loads = Array.from(repository.reading.readingLoads(id, plan.start, plan.end));
  return callRustDomain<number>('actualTodoDue', { input, loads });
}
