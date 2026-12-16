/** 待办优先度刻度及旧值边界换算。 */
import { DEFAULT_PRIORITY } from './priority-rules';

export const LEGACY_TODO_PRIORITY_SCALE = 'legacy-v1';
export const ASCENDING_TODO_PRIORITY_SCALE = 'ascending-v1';

export function isTodoPriorityScale(value: unknown): value is 'legacy-v1' | 'ascending-v1' {
  return value === ASCENDING_TODO_PRIORITY_SCALE || value === LEGACY_TODO_PRIORITY_SCALE;
}

export function isPriorityInteger(input: unknown, max = 10): input is number {
  return typeof input === 'number' && Number.isInteger(input) && input >= 0 && input <= max;
}

/** 调用方先检查旧输入是 null 或 0～9 整数。0 旧为最优先，新为未设置。 */
export function legacyTodoPriorityToAscending(priority: number | null): number {
  return priority === null ? DEFAULT_PRIORITY : 10 - priority;
}
