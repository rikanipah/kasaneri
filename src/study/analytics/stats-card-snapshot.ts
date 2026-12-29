/** 单趟流式聚合卡片当前状态快照：卡数分布、未来到期、间隔、稳定性、难度、可提取性与新增日。 */
import { t } from '../../core/i18n';
import { knownReviewAlgorithm, missingFastTrack } from '../../core/memory-gap';
import {
  DEFAULT_REVIEW_DECK_ID,
  type AddedDaysData,
  type CardCountsData,
  type CardCountSet,
  type DistributionData,
  type FutureDueData,
  type RetrievabilityData,
} from '../../core/model';
import { createStudyDayLocator, scheduledIntervalDaysBatch, type ScheduledIntervalInput } from '../../core/study-day';
import type { ClozeStatsRow } from '../store';
import { MedianSink } from './stats-median';

const MATURE_INTERVAL_DAYS = 21;

function intervalBucketIndex(v: number): number {
  if (v < 1) return 0;
  if (v < 3) return 1;
  if (v < 7) return 2;
  if (v < 14) return 3;
  if (v < 30) return 4;
  if (v < 90) return 5;
  if (v < 180) return 6;
  if (v < 365) return 7;
  return 8;
}

function percentToBin(pct: number, binSize = 1): number {
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped >= 100) return 100;
  return Math.floor(clamped / binSize) * binSize;
}

function emptyCardCountSet(): CardCountSet {
  return { newCards: 0, learn: 0, relearn: 0, young: 0, mature: 0, suspended: 0, buried: 0, total: 0 };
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

export interface CardSnapshotDeps {
  readonly now: number;
  readonly hour: number;
  readonly todayStart: number;
  resolveFsrsVersion(deckId: string): string;
  forgettingCurve(
    deckId: string,
    card: { stability: number; stabilityFast: number; difficulty: number },
    lastReviewAt: Date,
    nowDate: Date,
    elapsedDays?: number,
  ): number;
}

export interface CardSnapshotSummary {
  cardCounts: CardCountsData;
  futureDue: FutureDueData;
  intervals: DistributionData;
  stability: DistributionData;
  difficulty: DistributionData;
  retrievability: RetrievabilityData;
  addedDays: AddedDaysData;
  intervalBuckets: Array<{ label: string; count: number }>;
  stabilityBuckets: Array<{ label: string; count: number }>;
  difficultyBuckets: Array<{ label: string; count: number }>;
}

/** 单趟消费流式卡片快照，不物化整表；与历史复习事实聚合完全解耦。 */
export function aggregateCardSnapshot(cardRows: Iterable<ClozeStatsRow>, deps: CardSnapshotDeps): CardSnapshotSummary {
  const { now, hour, todayStart } = deps;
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

  const dayLocator = createStudyDayLocator(todayStart, hour);
  const deckVersionCache = new Map<string, string>();
  const createdOffsetCache = new Map<string, number | null>();
  const nowDate = new Date(now);
  const consumeChunk = (chunk: ClozeStatsRow[]) => {
    if (!chunk.length) return;
    const intervalInputs = new Array<{ state: ScheduledIntervalInput; queueDueAt: number }>(chunk.length);
    const createdMsList = new Array<number | null>(chunk.length);
    const preloadBuckets: number[] = [];
    for (let i = 0; i < chunk.length; i++) {
      const row = chunk[i]!;
      const stage = Number(row.stage || 0);
      const enabled = Number(row.enabled || 0) === 1;
      const dueAt = row.dueAt === null || row.dueAt === undefined ? now : Number(row.dueAt);
      const lastReviewMs =
        row.lastReviewAt === null || row.lastReviewAt === undefined ? null : Number(row.lastReviewAt);
      const parsedFinalDays =
        row.finalIntervalDays === null || row.finalIntervalDays === undefined
          ? undefined
          : Number(row.finalIntervalDays);
      const parsedStateDueAt = typeof row.stateDueAt === 'string' ? row.stateDueAt : undefined;
      intervalInputs[i] = {
        state: {
          finalIntervalDays: parsedFinalDays,
          dueAt: parsedStateDueAt,
          scheduledDays: Number(row.scheduledDays || 0),
          state: stage,
          dayLearning: Number(row.dayLearning || 0),
          lastReviewAt: lastReviewMs,
        },
        queueDueAt: dueAt,
      };
      if (stage !== 0 && enabled && row.dueAt !== null && row.dueAt !== undefined && Number.isFinite(dueAt)) {
        preloadBuckets.push(Math.floor(dueAt / 900000));
      }
      if (lastReviewMs !== null && Number.isFinite(lastReviewMs)) {
        preloadBuckets.push(Math.floor(lastReviewMs / 900000));
      }
      let createdMs: number | null = null;
      if (typeof row.createdAtMs === 'number' && Number.isFinite(row.createdAtMs)) {
        createdMs = row.createdAtMs;
      } else if (typeof row.createdAt === 'string' && row.createdAt) {
        if (!createdOffsetCache.has(row.createdAt)) createdMs = parseTimestampMs(row.createdAt);
      } else {
        createdMs = parseTimestampMs(row.createdAt);
      }
      createdMsList[i] = createdMs;
      if (createdMs !== null) preloadBuckets.push(Math.floor(createdMs / 900000));
    }
    const intervalDaysList = scheduledIntervalDaysBatch(intervalInputs, hour);
    if (preloadBuckets.length) dayLocator.preloadBuckets(preloadBuckets);

    for (let i = 0; i < chunk.length; i++) {
      const row = chunk[i]!;
      const stage = Number(row.stage || 0);
      const enabled = Number(row.enabled || 0) === 1;
      const buriedUntil = Number(row.buriedUntil || 0);
      const isBuried = enabled && buriedUntil > now;
      const dueAt = row.dueAt === null || row.dueAt === undefined ? now : Number(row.dueAt);
      const lastReviewMs =
        row.lastReviewAt === null || row.lastReviewAt === undefined ? null : Number(row.lastReviewAt);
      const intervalDays = intervalDaysList[i] ?? 0;
      const safeInterval = Number.isFinite(intervalDays) ? Math.max(0, intervalDays) : 0;

      if (enabled) {
        if (Number.isFinite(intervalDays)) intervalBuckets[intervalBucketIndex(intervalDays)]!.count++;
        const st = row.stability === null || row.stability === undefined ? NaN : Number(row.stability);
        if (Number.isFinite(st) && st > 0) stabilityBuckets[intervalBucketIndex(st)]!.count++;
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
        const dueDay = dayLocator.dayOffset(dueAt);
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

      if (lastReviewMs !== null && Number.isFinite(lastReviewMs) && Number.isFinite(stability) && stability > 0) {
        try {
          const deckId = row.reviewDeckId ? String(row.reviewDeckId) : DEFAULT_REVIEW_DECK_ID;
          let fsrsVersion = deckVersionCache.get(deckId);
          if (fsrsVersion === undefined) {
            fsrsVersion = deps.resolveFsrsVersion(deckId);
            deckVersionCache.set(deckId, fsrsVersion);
          }
          if (
            !knownReviewAlgorithm(row.algorithm_version) ||
            missingFastTrack(row.algorithm_version, fsrsVersion, row.stabilityFast)
          ) {
            unavailable++;
          } else {
            const elapsedDays = Math.max(0, -dayLocator.dayOffset(lastReviewMs));
            const rawR = deps.forgettingCurve(
              deckId,
              { stability, stabilityFast: Number(row.stabilityFast ?? 0), difficulty: Number(row.difficulty) || 5 },
              new Date(lastReviewMs),
              nowDate,
              elapsedDays,
            );
            const r = Math.max(0, Math.min(1, rawR));
            if (Number.isFinite(r)) {
              const key = String(percentToBin(r * 100, 1));
              retrievabilityBins[key] = (retrievabilityBins[key] || 0) + 1;
              retrievabilitySum += r;
              retrievabilityCount++;
            }
          }
        } catch {}
      }

      let createdOffset: number | null = null;
      if (typeof row.createdAtMs === 'number' && Number.isFinite(row.createdAtMs)) {
        createdOffset = Math.min(0, dayLocator.dayOffset(row.createdAtMs));
      } else if (typeof row.createdAt === 'string' && row.createdAt) {
        const cached = createdOffsetCache.get(row.createdAt);
        if (cached !== undefined) {
          createdOffset = cached;
        } else {
          const parsed = createdMsList[i] ?? null;
          createdOffset = parsed !== null ? Math.min(0, dayLocator.dayOffset(parsed)) : null;
          if (createdOffsetCache.size < 4096) createdOffsetCache.set(row.createdAt, createdOffset);
        }
      } else {
        const parsed = createdMsList[i] ?? null;
        if (parsed !== null) createdOffset = Math.min(0, dayLocator.dayOffset(parsed));
      }
      if (createdOffset !== null) {
        const key = String(createdOffset);
        addedDayBins[key] = (addedDayBins[key] || 0) + 1;
      }
    }
  };

  let chunk: ClozeStatsRow[] = [];
  for (const row of cardRows) {
    chunk.push(row);
    if (chunk.length >= 512) {
      consumeChunk(chunk);
      chunk = [];
    }
  }
  consumeChunk(chunk);

  return {
    cardCounts: { excludingInactive, includingInactive },
    futureDue: { days: futureDays, haveBacklog, dailyLoad: Math.round(dailyLoad) },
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
    addedDays: { days: addedDayBins, total: excludingInactive.total },
    intervalBuckets,
    stabilityBuckets,
    difficultyBuckets,
  };
}
