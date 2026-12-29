/** 统计窗口按学习日。样本本身是否间隔满 24 小时仍按实际时长判断。 */
import { offsetStudyDayStart } from '../../core/study-day';

export function retentionBounds(now: number, hour: number) {
  const start = (delta: number) => offsetStudyDayStart(now, hour, delta);
  return {
    todayStart: start(0),
    tomorrowStart: start(1),
    yesterdayStart: start(-1),
    lastWeekStart: start(-14),
    lastWeekEnd: start(-7),
    lastMonthStart: start(-29),
    lastYearStart: start(-364),
  };
}

interface RetentionFact {
  at: number;
  rating: number;
  lastReviewMs: number | null;
  ankiLastIvl: number | null;
  ankiType: number | null;
}
interface Bucket {
  key: string;
  pass: number;
  total: number;
  rate: number | null;
}

// 原生接口的月、年窗口固定为 30/365 个 24 小时。以学习日边界重算这两栏，其他栏沿用原生输出。
export function applyCalendarPeriods(
  periods: Bucket[],
  rows: readonly RetentionFact[],
  now: number,
  bounds: ReturnType<typeof retentionBounds>,
) {
  const month = periods.find(x => x.key === 'lastMonth'),
    year = periods.find(x => x.key === 'lastYear');
  if (!month || !year) return;
  month.total = month.pass = year.total = year.pass = 0;
  for (const row of rows) {
    if (row.at < bounds.lastYearStart || row.at > now) continue;
    const ivl = row.ankiLastIvl ?? 0;
    if (row.lastReviewMs ? row.at - row.lastReviewMs < 86400000 : row.ankiType !== 1 && ivl < 1 && ivl > -86400)
      continue;
    const pass = Number(row.rating > 1);
    year.total++;
    year.pass += pass;
    if (row.at >= bounds.lastMonthStart) {
      month.total++;
      month.pass += pass;
    }
  }
  for (const bucket of [month, year]) bucket.rate = bucket.total ? bucket.pass / bucket.total : null;
}
