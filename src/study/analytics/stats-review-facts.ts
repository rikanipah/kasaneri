/** 单趟流式聚合历史复习事实桶：学习日窗口、日历、今日详情、复习量、保留率、时段与评分按钮。 */
import type {
  AnswerButtonsData,
  ButtonGroupCounts,
  HourStat,
  HourlyBreakdownData,
  ReviewDayBucket,
  ReviewsData,
  TodayDetail,
  TrueRetentionBucket,
  TrueRetentionData,
} from '../../core/model';
import { createStudyDayLocator, dayStartMs, studyDayOffsetsBatch } from '../../core/study-day';

export interface ReviewBucketRow {
  bucket: number;
  firstSecond: number;
  rating: number;
  stage: number;
  ivlBand: number;
  cnt: number;
  durMs: number;
  missingTime: number;
}

export interface StatsTimeWindows {
  readonly now: number;
  readonly hour: number;
  readonly fromMs: number;
  readonly todayStart: number;
  readonly yesterdayStart: number;
  readonly weekStart: number;
  readonly monthStart: number;
  readonly threeMonthStart: number;
  readonly yearStart: number;
  readonly revlogFrom: number;
  readonly studyToday: string;
}

export interface ReviewFactsSummary {
  calendar: Record<string, number>;
  todayDetail: TodayDetail;
  reviews: ReviewsData;
  trueRetention: TrueRetentionData;
  hourlyBreakdown: HourlyBreakdownData;
  answerButtons: AnswerButtonsData;
  daily: Array<{ day: string; answers: number; forgot: number }>;
  ratings: Array<{ rating: number; count: number }>;
  buttons: { again: number; hard: number; good: number; easy: number };
  hourly: Array<{ label: string; count: number }>;
  today: { review: number; learning: number };
  studiedDays: number;
}

function emptyRetention(): TrueRetentionBucket {
  return { youngPassed: 0, youngFailed: 0, maturePassed: 0, matureFailed: 0 };
}

function emptyHours(): HourStat[] {
  return Array.from({ length: 24 }, () => ({ total: 0, correct: 0 }));
}

function emptyButtons(): ButtonGroupCounts {
  return {
    filtered: [0, 0, 0, 0],
    durationMs: { learning: 0, young: 0, mature: 0, filtered: 0 },
    learning: [0, 0, 0, 0],
    young: [0, 0, 0, 0],
    mature: [0, 0, 0, 0],
  };
}

function emptyReviewDay(): ReviewDayBucket {
  return { filtered: 0, learn: 0, relearn: 0, young: 0, mature: 0 };
}

export function studyDayDateKey(ms: number, dayStartHour: number): string {
  const d = new Date(dayStartMs(ms, dayStartHour));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function createStatsWindows(now: number, hour: number, span: 'year' | 'all', fromMs = 0): StatsTimeWindows {
  const [today, yesterday, week, month, threeMonth, year, revlogBound] = studyDayOffsetsBatch(
    now,
    hour,
    [0, -1, -6, -29, -89, -364, -366],
  );
  return {
    now,
    hour,
    fromMs,
    todayStart: today!.startMs,
    yesterdayStart: yesterday!.startMs,
    weekStart: week!.startMs,
    monthStart: month!.startMs,
    threeMonthStart: threeMonth!.startMs,
    yearStart: year!.startMs,
    revlogFrom: span === 'all' ? 0 : revlogBound!.startMs,
    studyToday: today!.dateKey,
  };
}

/** 单趟消费历史复习桶，共享一次遍历产出所有历史维度图表。 */
export function aggregateReviewFacts(
  revBuckets: Iterable<ReviewBucketRow>,
  windows: StatsTimeWindows,
): ReviewFactsSummary {
  const { hour, fromMs, todayStart, yesterdayStart, weekStart, monthStart, threeMonthStart, yearStart, revlogFrom } =
    windows;
  const calendar: Record<string, number> = {};
  const todayDetail: TodayDetail = {
    answerCount: 0,
    answerMillis: 0,
    filteredCount: 0,
    correctCount: 0,
    matureCount: 0,
    matureCorrect: 0,
    learnCount: 0,
    reviewCount: 0,
    relearnCount: 0,
  };
  const reviewCounts: Record<string, ReviewDayBucket> = {};
  const reviewTimes: Record<string, ReviewDayBucket> = {};
  const trueRetention: TrueRetentionData = {
    today: emptyRetention(),
    yesterday: emptyRetention(),
    week: emptyRetention(),
    month: emptyRetention(),
    year: emptyRetention(),
    allTime: emptyRetention(),
  };
  const hourlyBreakdown: HourlyBreakdownData = {
    oneMonth: emptyHours(),
    threeMonths: emptyHours(),
    oneYear: emptyHours(),
    allTime: emptyHours(),
  };
  const answerButtons: AnswerButtonsData = {
    oneMonth: emptyButtons(),
    threeMonths: emptyButtons(),
    oneYear: emptyButtons(),
    allTime: emptyButtons(),
  };
  const dailyMap = new Map<string, { day: string; answers: number; forgot: number }>();
  const ratingCounts = [0, 0, 0, 0];
  const hourlyCounts = new Array<number>(24).fill(0);
  const today = { review: 0, learning: 0 };

  const dayLocator = createStudyDayLocator(todayStart, hour);
  const consumeChunk = (chunk: ReviewBucketRow[]) => {
    if (!chunk.length) return;
    const buckets: number[] = [];
    for (const row of chunk) {
      if (Number(row.cnt) > 0) buckets.push(Number(row.bucket));
    }
    if (buckets.length) dayLocator.preloadBuckets(buckets);
    for (const row of chunk) {
      const bucket = Number(row.bucket);
      const at = bucket * 900000;
      const cnt = Number(row.cnt);
      if (cnt <= 0) continue;
      const info = dayLocator.getBucket(bucket);
      const calKey = info.dateKey;
      calendar[calKey] = (calendar[calKey] || 0) + cnt;

      const rating = Number(row.rating);
      const rawStage = Number(row.stage);
      const localHour = info.localHour;

      if (at >= fromMs) {
        let dEntry = dailyMap.get(calKey);
        if (!dEntry) {
          dEntry = { day: calKey, answers: 0, forgot: 0 };
          dailyMap.set(calKey, dEntry);
        }
        dEntry.answers += cnt;
        if (rating === 1) dEntry.forgot += cnt;
        if (rating >= 1 && rating <= 4) ratingCounts[rating - 1] += cnt;
        hourlyCounts[localHour] += cnt;
      }
      if (at >= todayStart) {
        if (rawStage === 2 || rawStage === 4) today.review += cnt;
        else today.learning += cnt;
      }

      if (at < revlogFrom) continue;
      if (rating < 1 || rating > 4) continue;
      const correct = rating > 1;
      const ivlBand = Number(row.ivlBand);
      const isReview = rawStage === 2;
      const filtered = rawStage === 4;
      const isRelearn = rawStage === 3;
      const isMature = ivlBand === 2;
      const takenMs = Number(row.durMs) || 0;

      if (at >= todayStart) {
        todayDetail.answerCount += cnt;
        todayDetail.answerMillis += takenMs;
        if (correct) todayDetail.correctCount += cnt;
        if (isMature) {
          todayDetail.matureCount += cnt;
          if (correct) todayDetail.matureCorrect += cnt;
        }
        if (row.missingTime) {
          todayDetail.missingTime = true;
          todayDetail.missingCount = (todayDetail.missingCount ?? 0) + row.missingTime;
        }
        if (filtered) todayDetail.filteredCount += cnt;
        else if (isReview) todayDetail.reviewCount += cnt;
        else if (isRelearn) todayDetail.relearnCount += cnt;
        else todayDetail.learnCount += cnt;
      }

      // Anki 仅在复习次数与耗时图中把日切首秒归给前一天。
      // SQL 拆开每个 15 分钟桶的首秒，回看一秒只会在学习日边界改变归日。
      const dayOffset = row.firstSecond ? info.prevSecondDayOffset : info.dayOffset;
      const dayKey = String(dayOffset);
      const countBucket = reviewCounts[dayKey] || (reviewCounts[dayKey] = emptyReviewDay());
      const timeBucket = reviewTimes[dayKey] || (reviewTimes[dayKey] = emptyReviewDay());
      const key = filtered ? 'filtered' : isReview ? (isMature ? 'mature' : 'young') : isRelearn ? 'relearn' : 'learn';
      countBucket[key] += cnt;
      timeBucket[key] += takenMs;
      if (row.missingTime) {
        timeBucket.missingTime = true;
        timeBucket.missingCount = (timeBucket.missingCount ?? 0) + row.missingTime;
      }

      if (isReview || filtered || ivlBand >= 1) {
        const recordRetention = (bucket: TrueRetentionBucket) => {
          if (isMature) {
            if (correct) bucket.maturePassed += cnt;
            else bucket.matureFailed += cnt;
          } else {
            if (correct) bucket.youngPassed += cnt;
            else bucket.youngFailed += cnt;
          }
        };
        recordRetention(trueRetention.allTime);
        if (at >= todayStart) recordRetention(trueRetention.today);
        else if (at >= yesterdayStart) recordRetention(trueRetention.yesterday);
        if (at >= weekStart) recordRetention(trueRetention.week);
        if (at >= monthStart) recordRetention(trueRetention.month);
        if (at >= yearStart) recordRetention(trueRetention.year);
      }

      const recordHour = (arr: HourStat[]) => {
        const slot = arr[localHour]!;
        slot.total += cnt;
        if (correct) slot.correct += cnt;
      };
      recordHour(hourlyBreakdown.allTime);
      if (at >= yearStart) recordHour(hourlyBreakdown.oneYear);
      if (at >= threeMonthStart) recordHour(hourlyBreakdown.threeMonths);
      if (at >= monthStart) recordHour(hourlyBreakdown.oneMonth);

      const btnIdx = rating - 1;
      const recordBtn = (group: ButtonGroupCounts) => {
        const band = filtered ? 'filtered' : isReview ? (isMature ? 'mature' : 'young') : 'learning';
        group[band][btnIdx] += cnt;
        const ms = group.durationMs[band];
        if (row.missingTime) group.missingTime = true;
        if (row.missingTime < cnt) group.durationMs[band] = (ms ?? 0) + takenMs;
        else if (group[band].reduce((a, b) => a + b, 0) === cnt) group.durationMs[band] = null;
      };
      recordBtn(answerButtons.allTime);
      if (at >= yearStart) recordBtn(answerButtons.oneYear);
      if (at >= threeMonthStart) recordBtn(answerButtons.threeMonths);
      if (at >= monthStart) recordBtn(answerButtons.oneMonth);
    }
  };

  let chunk: ReviewBucketRow[] = [];
  for (const row of revBuckets) {
    chunk.push(row);
    if (chunk.length >= 1024) {
      consumeChunk(chunk);
      chunk = [];
    }
  }
  consumeChunk(chunk);

  const daily = [...dailyMap.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const ratings: Array<{ rating: number; count: number }> = [];
  for (let r = 1; r <= 4; r++) {
    if (ratingCounts[r - 1] > 0) ratings.push({ rating: r, count: ratingCounts[r - 1] });
  }
  const hourly = Array.from({ length: 24 }, (_, h) => ({
    label: String(h).padStart(2, '0') + ':00',
    count: hourlyCounts[h],
  }));

  return {
    calendar,
    todayDetail,
    reviews: { count: reviewCounts, time: reviewTimes },
    trueRetention,
    hourlyBreakdown,
    answerButtons,
    daily,
    ratings,
    buttons: { again: ratingCounts[0], hard: ratingCounts[1], good: ratingCounts[2], easy: ratingCounts[3] },
    hourly,
    today,
    studiedDays: daily.length,
  };
}
