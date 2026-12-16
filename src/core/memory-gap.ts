/** 已学卡的快轨必须来自实际记忆状态，不能用慢轨补齐。 */
import { validStudyDate } from './study-day';

export function knownReviewAlgorithm(value: unknown): boolean {
  return typeof value === 'string' && /^ts-fsrs\/6\.0\.0:FSRS-[67]$/.test(value);
}

export function missingFastTrack(algorithm: string | null, model: string, fast: unknown): boolean {
  return (
    (model === 'FSRS-7' || !!algorithm?.endsWith(':FSRS-7')) &&
    !(typeof fast === 'number' && Number.isFinite(fast) && fast > 0)
  );
}

/** 有效评价后的学习、复习与重学状态。新卡初始状态不参与此检查。 */
export function validLearnedMemory(value: { state: number; difficulty: number; stability: number }): boolean {
  return (
    [1, 2, 3].includes(value.state) &&
    Number.isFinite(value.difficulty) &&
    value.difficulty >= 1 &&
    value.difficulty <= 10 &&
    Number.isFinite(value.stability) &&
    value.stability > 0
  );
}

/** 排程 JSON 只接受时间戳和日期字符串，避免隐式转换对象或布尔值。 */
export function memoryTime(value: unknown): number {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return new Date(value).getTime();
  if (typeof value !== 'string') return NaN;
  // 先校验原始日历日。偏移量可使合法时间跨越 UTC 日期，不能用转换后的日期比较。
  const text = value.trim();
  if (!validStudyDate(text.slice(0, 10))) return NaN;
  return Date.parse(text);
}

export function learnedDates(state: { lastReviewAt?: unknown; dueAt?: unknown }) {
  const last = memoryTime(state.lastReviewAt);
  const due = memoryTime(state.dueAt);
  return Number.isFinite(last) && Number.isFinite(due) ? { last, due } : null;
}
