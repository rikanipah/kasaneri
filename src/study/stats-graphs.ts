/** Anki 对齐的统计聚合计算：今天、预测、日程、复习、分布、保留率、逐小时、按钮与新增。 */
import { t } from '../core/i18n';
import { DEFAULT_REVIEW_DECK_ID, isReviewDeckId } from '../core/model';
import { dayStartMs, offsetStudyDayStart, studyDayInterval } from '../core/study-day';
import { scheduledIntervalDays } from './quota';
import type { StatsContext } from './stats';

export interface StatsFilter {
  where: string;
  args: any[];
}

export interface TodayDetail {
  answerCount: number;
  answerMillis: number;
  correctCount: number;
  matureCount: number;
  matureCorrect: number;
  learnCount: number;
  reviewCount: number;
  relearnCount: number;
}

export interface FutureDueData {
  days: Record<string, number>;
  haveBacklog: boolean;
  dailyLoad: number;
}

export interface ReviewDayBucket {
  learn: number;
  relearn: number;
  young: number;
  mature: number;
}

export interface ReviewsData {
  count: Record<string, ReviewDayBucket>;
  time: Record<string, ReviewDayBucket>;
}

export interface CardCountSet {
  newCards: number;
  learn: number;
  relearn: number;
  young: number;
  mature: number;
  suspended: number;
  buried: number;
  total: number;
}

export interface CardCountsData {
  excludingInactive: CardCountSet;
  includingInactive: CardCountSet;
}

export interface DistributionData {
  bins: Record<string, number>;
  median: number;
  total: number;
}

export interface RetrievabilityData {
  bins: Record<string, number>;
  average: number;
  estimatedKnown: number;
  total: number;
}

export interface TrueRetentionBucket {
  youngPassed: number;
  youngFailed: number;
  maturePassed: number;
  matureFailed: number;
}

export interface TrueRetentionData {
  today: TrueRetentionBucket;
  yesterday: TrueRetentionBucket;
  week: TrueRetentionBucket;
  month: TrueRetentionBucket;
  year: TrueRetentionBucket;
  allTime: TrueRetentionBucket;
}

export interface HourStat {
  total: number;
  correct: number;
}

export interface HourlyBreakdownData {
  oneMonth: HourStat[];
  threeMonths: HourStat[];
  oneYear: HourStat[];
  allTime: HourStat[];
}

export interface ButtonGroupCounts {
  learning: [number, number, number, number];
  young: [number, number, number, number];
  mature: [number, number, number, number];
}

export interface AnswerButtonsData {
  oneMonth: ButtonGroupCounts;
  threeMonths: ButtonGroupCounts;
  oneYear: ButtonGroupCounts;
  allTime: ButtonGroupCounts;
}

export interface AddedDaysData {
  days: Record<string, number>;
  total: number;
}

export interface AnkiStatsExtra {
  daily: Array<{ day: string; answers: number; forgot: number }>;
  ratings: Array<{ rating: number; count: number }>;
  buttons: { again: number; hard: number; good: number; easy: number };
  hourly: Array<{ label: string; count: number }>;
  today: { review: number; learning: number };
  studiedDays: number;
  intervalBuckets: Array<{ label: string; count: number }>;
  stabilityBuckets: Array<{ label: string; count: number }>;
  difficultyBuckets: Array<{ label: string; count: number }>;
}

export interface AnkiStatsPayload {
  span: 'year' | 'all';
  todayDetail: TodayDetail;
  futureDue: FutureDueData;
  calendar: Record<string, number>;
  reviews: ReviewsData;
  cardCounts: CardCountsData;
  intervals: DistributionData;
  stability: DistributionData;
  difficulty: DistributionData;
  retrievability: RetrievabilityData;
  trueRetention: TrueRetentionData;
  hourlyBreakdown: HourlyBreakdownData;
  answerButtons: AnswerButtonsData;
  addedDays: AddedDaysData;
  decks: Array<{ id: string; path: string }>;
}

function localCalendarDateKey(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

const MATURE_INTERVAL_DAYS = 21;
/** 中位数样本上限：超出后改用定长水塘抽样，堆内存不再随卡片数增长。 */
const MEDIAN_SAMPLE_LIMIT = 200_000;

class MedianSink {
  private slots = new Float64Array(MEDIAN_SAMPLE_LIMIT);
  private filled = 0;
  private seen = 0;

  add(value: number): void {
    this.seen++;
    if (this.filled < MEDIAN_SAMPLE_LIMIT) {
      this.slots[this.filled++] = value;
      return;
    }
    const at = Math.floor(Math.random() * this.seen);
    if (at < MEDIAN_SAMPLE_LIMIT) this.slots[at] = value;
  }

  get total(): number {
    return this.seen;
  }

  median(): number {
    if (!this.filled) return 0;
    const values = this.slots.subarray(0, this.filled);
    values.sort();
    const mid = Math.floor(values.length / 2);
    return values.length % 2 === 0 ? (values[mid - 1]! + values[mid]!) / 2 : values[mid]!;
  }
}

function percentToBin(pct: number, binSize = 1): number {
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped >= 100) return 100 - binSize;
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
  return { learning: [0, 0, 0, 0], young: [0, 0, 0, 0], mature: [0, 0, 0, 0] };
}

function emptyReviewDay(): ReviewDayBucket {
  return { learn: 0, relearn: 0, young: 0, mature: 0 };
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
  args: any[],
  span: 'year' | 'all',
  options?: { fromMs?: number; isGlobal?: boolean },
): AnkiStatsPayload & { extra: AnkiStatsExtra } {
  const now = context.now();
  const hour = context.settings.dayStartHour;
  const fromMs = options?.fromMs ?? 0;
  const isGlobal = options?.isGlobal === true;
  const todayStart = dayStartMs(now, hour);
  const yesterdayStart = offsetStudyDayStart(now, hour, -1);
  const weekStart = offsetStudyDayStart(now, hour, -6);
  const monthStart = offsetStudyDayStart(now, hour, -29);
  const threeMonthStart = offsetStudyDayStart(now, hour, -89);
  const yearStart = offsetStudyDayStart(now, hour, -364);
  const revlogFrom = span === 'all' ? 0 : offsetStudyDayStart(now, hour, -366);

  const cardRows = context.repository
    .query(`SELECT n.id,n.created_at AS createdAt,n.study_ready AS studyReady,
      r.enabled,r.stage,r.due_at AS dueAt,r.buried_until AS buriedUntil,r.day_learning AS dayLearning,
      r.scheduled_days AS scheduledDays,r.stability,r.difficulty,r.last_review_at AS lastReviewAt,
      r.review_deck_id AS reviewDeckId,r.algorithm_version,
      CASE WHEN r.stage>0 AND r.scheduled_days=0 AND r.state LIKE '%finalIntervalDays%' THEN json_extract(r.state,'$.finalIntervalDays') END AS finalIntervalDays,
      CASE WHEN r.stage>0 AND r.due_at IS NULL AND r.state LIKE '%dueAt%' THEN json_extract(r.state,'$.dueAt') END AS stateDueAt
    FROM nodes n
    LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE ${scope} AND n.kind='cloze'`)
    .iterate(...args) as Iterable<Record<string, unknown>>;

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
    const rawEnabled = Number(row.enabled || 0) === 1;
    const enabled = rawEnabled && Number(row.studyReady || 0) === 1;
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

    if (rawEnabled) {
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
        const scheduler = context.schedulerForDeck(deckId);
        const lastReviewAt = new Date(Number(row.lastReviewAt));
        if (Number.isFinite(lastReviewAt.getTime())) {
          const elapsed = Math.max(0, scheduler.chrono.difference(lastReviewAt, nowDate));
          const r = Math.max(0, Math.min(1, scheduler.model.forgettingCurve({ stability }, elapsed)));
          const key = String(percentToBin(r * 100, 1));
          retrievabilityBins[key] = (retrievabilityBins[key] || 0) + 1;
          retrievabilitySum += r;
          retrievabilityCount++;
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
  let revBuckets: Array<{ bucket: number; rating: number; stage: number; ivlBand: number; cnt: number; durMs: number }>;
  if (isGlobal) {
    revBuckets = context.repository
      .query(`SELECT
        g.bucket,g.rating,g.stage,g.ivl_band AS ivlBand,
        g.cnt-COALESCE(d.cnt,0) AS cnt,
        g.dur_ms-COALESCE(d.dur_ms,0) AS durMs
      FROM review_log_global_rollup g
      LEFT JOIN (
        SELECT r.bucket,r.rating,r.stage,r.ivl_band,SUM(r.cnt) AS cnt,SUM(r.dur_ms) AS dur_ms
        FROM nodes n JOIN review_log_node_rollup r ON r.node_id=n.id
        WHERE n.deleted_at IS NOT NULL OR n.kind='folder'
        GROUP BY r.bucket,r.rating,r.stage,r.ivl_band
      ) d ON d.bucket=g.bucket AND d.rating=g.rating AND d.stage=g.stage AND d.ivl_band=g.ivl_band
      WHERE g.cnt-COALESCE(d.cnt,0)>0`)
      .all() as typeof revBuckets;
  } else {
    const needsReviewJoin = /\br\./.test(scope);
    const needsReadingJoin = /\bs\./.test(scope);
    const revJoin =
      `FROM review_log_node_rollup l JOIN nodes n ON n.id=l.node_id` +
      (needsReviewJoin ? ' LEFT JOIN review_cards r ON r.node_id=n.id' : '') +
      (needsReadingJoin ? ' LEFT JOIN reading_state s ON s.node_id=n.id' : '');
    revBuckets = context.repository
      .query(`SELECT
        l.bucket,l.rating,l.stage,l.ivl_band AS ivlBand,
        SUM(l.cnt) AS cnt,SUM(l.dur_ms) AS durMs
      ${revJoin}
      WHERE ${scope} AND l.cnt>0
      GROUP BY l.bucket,l.rating,l.stage,l.ivl_band`)
      .all(...args) as typeof revBuckets;
  }

  const todayDetail: TodayDetail = {
    answerCount: 0,
    answerMillis: 0,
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
      const dayKey = localCalendarDateKey(at);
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
      if (rawStage === 2) today.review += cnt;
      else today.learning += cnt;
    }

    if (at < revlogFrom) continue;
    if (rating < 1 || rating > 4) continue;
    const correct = rating > 1;
    const ivlBand = Number(row.ivlBand);
    const isReview = rawStage === 2;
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
      if (isReview) todayDetail.reviewCount += cnt;
      else if (isRelearn) todayDetail.relearnCount += cnt;
      else todayDetail.learnCount += cnt;
    }

    const dayOffset = studyDayInterval(todayStart, at, hour);
    const dayKey = String(dayOffset);
    const countBucket = reviewCounts[dayKey] || (reviewCounts[dayKey] = emptyReviewDay());
    const timeBucket = reviewTimes[dayKey] || (reviewTimes[dayKey] = emptyReviewDay());
    if (isReview) {
      if (isMature) {
        countBucket.mature += cnt;
        timeBucket.mature += takenMs;
      } else {
        countBucket.young += cnt;
        timeBucket.young += takenMs;
      }
    } else if (isRelearn) {
      countBucket.relearn += cnt;
      timeBucket.relearn += takenMs;
    } else {
      countBucket.learn += cnt;
      timeBucket.learn += takenMs;
    }

    if (isReview || ivlBand >= 1) {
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
      if (isReview) {
        if (isMature) group.mature[btnIdx] += cnt;
        else group.young[btnIdx] += cnt;
      } else {
        group.learning[btnIdx] += cnt;
      }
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

  const decks = [...context.profiles.folders.keys()]
    .filter(isReviewDeckId)
    .map(id => ({ id, path: context.profiles.configuration(id).path }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));

  return {
    span,
    todayDetail,
    futureDue: { days: futureDays, haveBacklog, dailyLoad: Math.round(dailyLoad) },
    calendar,
    reviews: { count: reviewCounts, time: reviewTimes },
    cardCounts: { excludingInactive, includingInactive },
    intervals: { bins: intervalBins, median: intervalValues.median(), total: intervalValues.total },
    stability: { bins: stabilityBins, median: stabilityValues.median(), total: stabilityValues.total },
    difficulty: { bins: difficultyBins, median: difficultyValues.median(), total: difficultyValues.total },
    retrievability: {
      bins: retrievabilityBins,
      average: retrievabilityCount ? (retrievabilitySum * 100) / retrievabilityCount : 0,
      estimatedKnown: Math.round(retrievabilitySum),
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
