/** 待办只在评价落日时选择实际日期，不改动算法周期或已经到期的任务。 */
import { constrainedFuzzBounds, stableRandom } from '../core/study-fuzz';
import { offsetStudyDayStart, studyDayInterval } from '../core/study-day';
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
  const hour = settings.dayStartHour;
  const ideal = studyDayInterval(at, due, hour);
  if (!settings.readingFuzz || ideal < 3) return due;
  // 暂按复习的安全抖动区间，再限制单侧最多两周，避免长间隔无界扫描。
  const [lower, upper] = constrainedFuzzBounds(days[priority]!, 1, Number.MAX_SAFE_INTEGER);
  const first = Math.max(2, lower, ideal - 14);
  const last = Math.min(upper, ideal + 14);
  if (first >= last) return due;
  const date = (offset: number) => offsetStudyDayStart(at, hour, offset);
  const loads = new Map<number, number>();
  for (const bucket of repository.reading.readingLoads(id, date(first), date(last + 1))) {
    const offset = studyDayInterval(at, bucket.due, hour);
    loads.set(offset, (loads.get(offset) ?? 0) + bucket.count);
  }
  const capacity = settings.shareEasyDays ? settings.easyDays : settings.readingEasyDays;
  let lightest = Infinity;
  const candidates: number[] = [];
  for (let offset = first; offset <= last; offset++) {
    const actual = date(offset);
    if (!Number.isSafeInteger(actual)) continue;
    const weekday = (new Date(actual).getDay() + 6) % 7;
    const pressure = ((loads.get(offset) ?? 0) + 1) / capacity[weekday]!;
    if (pressure < lightest) {
      lightest = pressure;
      candidates.length = 0;
    }
    if (pressure === lightest) candidates.push(actual);
  }
  // 以算法学习日为种子，预览和正式提交间的秒数差异不会令日期漂移。
  const seed = [id, action, count, due].join('|');
  return candidates[Math.floor(stableRandom(seed) * candidates.length)] ?? due;
}
