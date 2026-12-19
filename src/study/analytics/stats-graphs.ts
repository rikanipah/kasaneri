/** Anki 对齐的统计聚合计算：今天、预测、日程、复习、分布、保留率、逐小时、按钮与新增。 */
import { knownReviewAlgorithm, missingFastTrack } from '../../core/memory-gap';
import { t } from '../../core/i18n';
import {
  DEFAULT_REVIEW_DECK_ID,
  isReviewDeckId,
  type AnkiStatsExtra,
  type AnkiStatsPayload,
  type AnswerButtonsData,
  type ButtonGroupCounts,
  type CardCountSet,
  type HourStat,
  type HourlyBreakdownData,
  type ReviewDayBucket,
  type TodayDetail,
  type TrueRetentionBucket,
  type TrueRetentionData,
} from '../../core/model';
import { dayStartMs, offsetStudyDayStart, scheduledIntervalDays, studyDayInterval } from '../../core/study-day';
import { iterateClozeStatsRows, iterateReviewBuckets } from '../store';
import { MedianSink } from './stats-median';
import type { StatsContext } from './stats';

export type {
  AddedDaysData,
  AnkiStatsExtra,
  AnkiStatsPayload,
  AnswerButtonsData,
  ButtonGroupCounts,
  CardCountSet,
  CardCountsData,
  DistributionData,
  FutureDueData,
  HourStat,
  HourlyBreakdownData,
  RetrievabilityData,
  ReviewDayBucket,
  ReviewsData,
  TodayDetail,
  TrueRetentionBucket,
  TrueRetentionData,
} from '../../core/model';

export interface StatsFilter {
  where: string;
  args: Array<string | number | null>;
}

const MATURE_INTERVAL_DAYS = 21;

function percentToBin(pct: number, binSize = 1): number {
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped >= 100) return 100;
  return Math.floor(clamped / binSize) * binSize;
}

function emptyCardCountSet(): CardCountSet {
  return { newCards: 0, learn: 0, relearn: 0, young: 0, mature: 0, suspended: 0, buried: 0, total: 0 };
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

function incrementCardStage(set: CardCountSet, stage: number, intervalDays: number) {
  if (stage === 0) set.newCards++;
  else if (stage === 1) set.learn++;
  else if (stage === 3) set.relearn++;
  else if (intervalDays < MATURE_INTERVAL_DAYS) set.young++;
  else set.mature++;
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

export function studyDayDateKey(ms: number, dayStartHour: number): string {
  const d = new Date(dayStartMs(ms, dayStartHour));
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

export function computeAnkiStats(
  context: StatsContext,
  scope: string,
  args: unknown[],
  span: 'year' | 'all',
  options?: { fromMs?: number; isGlobal?: boolean },
): AnkiStatsPayload & { extra: AnkiStatsExtra } {
  const now = context.now();
  const hour = context.pool.getSettings().dayStartHour;
  const fromMs = options?.fromMs ?? 0;
  const todayStart = dayStartMs(now, hour);
  const yesterdayStart = offsetStudyDayStart(now, hour, -1);
  const weekStart = offsetStudyDayStart(now, hour, -6);
  const monthStart = offsetStudyDayStart(now, hour, -29);
  const threeMonthStart = offsetStudyDayStart(now, hour, -89);
  const yearStart = offsetStudyDayStart(now, hour, -364);
  const revlogFrom = span === 'all' ? 0 : offsetStudyDayStart(now, hour, -366);

  const cardRows = iterateClozeStatsRows(context.store.repository, scope, args);

  const excludingInactive = emptyCardCountSet();
  const includingInactive = emptyCardCountSet();
  const futureDays: Record<string, number> = {};
  let haveBacklog = false;
  let dailyLoad = 0;

  const intervalBins: Record<string, number> = {};
  const intervalValues = new MedianSink();
  const stabilityBins: Record<string, number> = {};
  const stabilityValues = new MedianSink();
  const difficultyBins: Record<string, number> = {};
  const difficultyValues = new MedianSink();
  const retrievabilityBins: Record<string, number> = {};
  let retrievabilitySum = 0;
  let retrievabilityCount = 0;
  let unavailable = 0;
  const addedDayBins: Record<string, number> = {};

  const bucketsOf = (value: number, edges: number[]) => edges.findIndex(edge => value < edge);
  const intervalEdges = [1, 3, 7, 14, 30, 90, 180, 365, Infinity];
  const intervalLabels = [
    t('<1 天'),
    t('1–3 天'),
    t('3–7 天'),
    t('7–14 天'),
    t('14–30 天'),
    t('30–90 天'),
    t('90–180 天'),
    t('180–365 天'),
    t('>365 天'),
  ];
  const intervalBuckets = intervalLabels.map(label => ({ label, count: 0 }));
  const stabilityBuckets = intervalLabels.map(label => ({ label, count: 0 }));
  const difficultyBuckets = Array.from({ length: 10 }, (_, index) => ({ label: String(index + 1), count: 0 }));

  const nowDate = new Date(now);
  for (const row of cardRows) {
    const stage = Number(row.stage || 0);
    const enabled = Number(row.enabled || 0) === 1;
    const buriedUntil = Number(row.buriedUntil || 0);
    const isBuried = enabled && buriedUntil > now;
    const dueAt = row.dueAt === null || row.dueAt === undefined ? now : Number(row.dueAt);
    const parsedFinalDays =
      row.finalIntervalDays === null || row.finalIntervalDays === undefined ? undefined : Number(row.finalIntervalDays);
    const parsedStateDueAt = typeof row.stateDueAt === 'string' ? row.stateDueAt : undefined;
    const intervalDays = scheduledIntervalDays(
      {
        finalIntervalDays: parsedFinalDays,
        dueAt: parsedStateDueAt,
        scheduledDays: Number(row.scheduledDays || 0),
        state: stage,
        dayLearning: Number(row.dayLearning || 0),
        lastReviewAt:
          row.lastReviewAt === null || row.lastReviewAt === undefined
            ? undefined
            : new Date(Number(row.lastReviewAt)).toISOString(),
      },
      dueAt,
      hour,
    );
    const safeInterval = Number.isFinite(intervalDays) ? Math.max(0, intervalDays) : 0;

    if (enabled) {
      if (Number.isFinite(intervalDays)) intervalBuckets[Math.max(0, bucketsOf(intervalDays, intervalEdges))]!.count++;
      const st = row.stability === null || row.stability === undefined ? NaN : Number(row.stability);
      if (Number.isFinite(st) && st > 0) stabilityBuckets[Math.max(0, bucketsOf(st, intervalEdges))]!.count++;
      const df = row.difficulty === null || row.difficulty === undefined ? NaN : Number(row.difficulty);
      if (Number.isFinite(df) && df > 0) difficultyBuckets[Math.min(9, Math.max(0, Math.round(df) - 1))]!.count++;
    }

    excludingInactive.total++;
    includingInactive.total++;
    incrementCardStage(includingInactive, stage, safeInterval);
    if (!enabled) excludingInactive.suspended++;
    else if (isBuried) excludingInactive.buried++;
    else incrementCardStage(excludingInactive, stage, safeInterval);

    if (stage !== 0 && enabled && row.dueAt !== null && row.dueAt !== undefined) {
      const dueDay = studyDayInterval(todayStart, dueAt, hour);
      dailyLoad += 1 / Math.max(1, Math.round(safeInterval));
      if (!(dueDay <= 0 && isBuried)) {
        if (dueDay < 0) haveBacklog = true;
        const key = String(dueDay);
        futureDays[key] = (futureDays[key] || 0) + 1;
      }
    }

    if ((stage === 2 || stage === 3) && Number.isFinite(intervalDays)) {
      const rounded = Math.max(0, Math.round(safeInterval));
      const key = String(rounded);
      intervalBins[key] = (intervalBins[key] || 0) + 1;
      intervalValues.add(safeInterval);
    }

    const stability = row.stability === null || row.stability === undefined ? NaN : Number(row.stability);
    if (Number.isFinite(stability) && stability > 0) {
      const rounded = Math.max(0, Math.round(stability));
      const key = String(rounded);
      stabilityBins[key] = (stabilityBins[key] || 0) + 1;
      stabilityValues.add(stability);
    }

    const difficulty = row.difficulty === null || row.difficulty === undefined ? NaN : Number(row.difficulty);
    if (Number.isFinite(difficulty) && difficulty > 0) {
      const pct = Math.max(0, Math.min(100, ((difficulty - 1) / 9) * 100));
      const key = String(percentToBin(pct, 1));
      difficultyBins[key] = (difficultyBins[key] || 0) + 1;
      difficultyValues.add(pct);
    }

    if (row.lastReviewAt !== null && row.lastReviewAt !== undefined && Number.isFinite(stability) && stability > 0) {
      try {
        const deckId = row.reviewDeckId ? String(row.reviewDeckId) : DEFAULT_REVIEW_DECK_ID;
        if (
          !knownReviewAlgorithm(row.algorithm_version) ||
          missingFastTrack(
            row.algorithm_version,
            context.pool.getProfiles().resolve(deckId).fsrsVersion,
            row.stabilityFast,
          )
        ) {
          unavailable++;
        } else {
          const scheduler = context.pool.schedulerForDeck(deckId);
          const lastReviewAt = new Date(Number(row.lastReviewAt));
          if (Number.isFinite(lastReviewAt.getTime())) {
            const elapsed = Math.max(0, scheduler.chrono.difference(lastReviewAt, nowDate));
            const r = Math.max(
              0,
              Math.min(
                1,
                scheduler.model.forgettingCurve(
                  { stability, stabilityFast: row.stabilityFast ?? 0, difficulty: Number(row.difficulty) || 5 },
                  elapsed,
                ),
              ),
            );
            if (Number.isFinite(r)) {
              const key = String(percentToBin(r * 100, 1));
              retrievabilityBins[key] = (retrievabilityBins[key] || 0) + 1;
              retrievabilitySum += r;
              retrievabilityCount++;
            }
          }
        }
      } catch {}
    }

    const createdMs = parseTimestampMs(row.createdAt);
    if (createdMs !== null) {
      const dayOffset = Math.min(0, studyDayInterval(todayStart, createdMs, hour));
      const key = String(dayOffset);
      addedDayBins[key] = (addedDayBins[key] || 0) + 1;
    }
  }

  const calendar: Record<string, number> = {};
  const revBuckets = iterateReviewBuckets(context.store.repository, scope, args, now);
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

  for (const row of revBuckets) {
    const at = Number(row.bucket) * 900000;
    const cnt = Number(row.cnt);
    if (cnt <= 0) continue;
    const calKey = studyDayDateKey(at, hour);
    calendar[calKey] = (calendar[calKey] || 0) + cnt;

    const rating = Number(row.rating);
    const rawStage = Number(row.stage);
    const localHour = new Date(at).getHours();

    if (at >= fromMs) {
      const dayKey = calKey;
      let dEntry = dailyMap.get(dayKey);
      if (!dEntry) {
        dEntry = { day: dayKey, answers: 0, forgot: 0 };
        dailyMap.set(dayKey, dEntry);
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
      if (row.missingTime) todayDetail.missingTime = true;
      if (filtered) todayDetail.filteredCount += cnt;
      else if (isReview) todayDetail.reviewCount += cnt;
      else if (isRelearn) todayDetail.relearnCount += cnt;
      else todayDetail.learnCount += cnt;
    }

    // Anki 仅在复习次数与耗时图中把日切首秒归给前一天。
    // SQL 拆开每个 15 分钟桶的首秒，回看一秒只会在学习日边界改变归日。
    const dayOffset = studyDayInterval(todayStart, row.firstSecond ? at - 1000 : at, hour);
    const dayKey = String(dayOffset);
    const countBucket = reviewCounts[dayKey] || (reviewCounts[dayKey] = emptyReviewDay());
    const timeBucket = reviewTimes[dayKey] || (reviewTimes[dayKey] = emptyReviewDay());
    const key = filtered ? 'filtered' : isReview ? (isMature ? 'mature' : 'young') : isRelearn ? 'relearn' : 'learn';
    countBucket[key] += cnt;
    timeBucket[key] += takenMs;
    if (row.missingTime) timeBucket.missingTime = true;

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
      group.durationMs[band] = row.missingTime || ms === null ? null : ms + takenMs;
    };
    recordBtn(answerButtons.allTime);
    if (at >= yearStart) recordBtn(answerButtons.oneYear);
    if (at >= threeMonthStart) recordBtn(answerButtons.threeMonths);
    if (at >= monthStart) recordBtn(answerButtons.oneMonth);
  }

  const daily = [...dailyMap.values()].sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const ratings: Array<{ rating: number; count: number }> = [];
  for (let r = 1; r <= 4; r++) {
    if (ratingCounts[r - 1] > 0) ratings.push({ rating: r, count: ratingCounts[r - 1] });
  }
  const hourly = Array.from({ length: 24 }, (_, h) => ({
    label: String(h).padStart(2, '0') + ':00',
    count: hourlyCounts[h],
  }));

  const decks = [...context.pool.getProfiles().folders.keys()]
    .filter(isReviewDeckId)
    .map(id => ({ id, path: context.pool.getProfiles().configuration(id).path }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));

  return {
    span,
    todayDetail,
    futureDue: { days: futureDays, haveBacklog, dailyLoad: Math.round(dailyLoad) },
    studyToday: studyDayDateKey(now, hour),
    calendar,
    reviews: { count: reviewCounts, time: reviewTimes },
    cardCounts: { excludingInactive, includingInactive },
    intervals: {
      bins: intervalBins,
      median: intervalValues.median(),
      sampled: intervalValues.sampled,
      total: intervalValues.total,
    },
    stability: {
      bins: stabilityBins,
      median: stabilityValues.median(),
      sampled: stabilityValues.sampled,
      total: stabilityValues.total,
    },
    difficulty: {
      bins: difficultyBins,
      median: difficultyValues.median(),
      sampled: difficultyValues.sampled,
      total: difficultyValues.total,
    },
    retrievability: {
      unavailable,
      bins: retrievabilityBins,
      average: retrievabilityCount ? (retrievabilitySum * 100) / retrievabilityCount : null,
      estimatedKnown: retrievabilityCount ? Math.round(retrievabilitySum) : null,
      total: retrievabilityCount,
    },
    trueRetention,
    hourlyBreakdown,
    answerButtons,
    addedDays: { days: addedDayBins, total: excludingInactive.total },
    decks,
    extra: {
      daily,
      ratings,
      buttons: { again: ratingCounts[0], hard: ratingCounts[1], good: ratingCounts[2], easy: ratingCounts[3] },
      hourly,
      today,
      studiedDays: daily.length,
      intervalBuckets,
      stabilityBuckets,
      difficultyBuckets,
    },
  };
}
