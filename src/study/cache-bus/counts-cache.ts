/** 计数缓存（15 秒 TTL + 大库精确增量计数）与跨日自动解搁置状态管理器。 */
import type { DailySlots, FolderCounts } from '../../core/model';
import { dayStartMs } from '../../core/study-day';
import type { StudyInvalidationBus } from './invalidation-bus';

export const INCREMENTAL_ENABLE_THRESHOLD = 4096;
export const INCREMENTAL_RELEASE_THRESHOLD = 3072;

export interface StatsCacheEntry {
  at: number;
  dayStart: number;
  value: Record<string, FolderCounts>;
  total: FolderCounts;
  direct: Map<string, DailySlots>;
  incremental?: boolean;
  stamp?: string;
  nextBoundaryAt?: number;
  blockedJson?: string;
}

export interface ReviewCountsCacheEntry<T> {
  at: number;
  dayStart: number;
  value: T;
}

export interface QueueDeckBuckets {
  fresh: number;
  review: number;
  intradayLearning: number;
  dayLearning: number;
}

export interface QueueCountsCacheEntry {
  scopeKey: string;
  blockedJson: string;
  dayStart: number;
  learnAheadMs: number;
  stamp: string;
  nextBoundaryAt: number;
  totalDue: number;
  decks: Map<string, QueueDeckBuckets>;
}

export interface ReviewRowContribution {
  review_deck_id: string;
  enabled: number;
  eligible?: number | null;
  stage: number;
  day_learning?: number | null;
  due_at: number;
  buried_until?: number | null;
}

export interface ReadingRowContribution {
  enabled: number;
  eligible?: number | null;
  due_at: number;
  buried_until?: number | null;
}

const CACHE_TTL_MS = 15000;

function reviewBuckets(row: ReviewRowContribution | null | undefined, now: number, horizon: number): QueueDeckBuckets {
  if (!row || row.enabled !== 1 || (row.eligible !== undefined && row.eligible !== 1)) {
    return { fresh: 0, review: 0, intradayLearning: 0, dayLearning: 0 };
  }
  if (Number(row.buried_until || 0) > now) {
    return { fresh: 0, review: 0, intradayLearning: 0, dayLearning: 0 };
  }
  const stage = Number(row.stage);
  const dueAt = Number(row.due_at);
  const dayLearning = Number(row.day_learning || 0) === 1;
  return {
    fresh: stage === 0 && dueAt <= now ? 1 : 0,
    review: stage === 2 && dueAt <= now ? 1 : 0,
    intradayLearning: (stage === 1 || stage === 3) && !dayLearning && dueAt <= horizon ? 1 : 0,
    dayLearning: (stage === 1 || stage === 3) && dayLearning && dueAt <= now ? 1 : 0,
  };
}

function isReadingDue(row: ReadingRowContribution | null | undefined, now: number): number {
  if (!row || row.enabled !== 1 || (row.eligible !== undefined && row.eligible !== 1)) return 0;
  return Number(row.due_at) <= now && Number(row.buried_until || 0) <= now ? 1 : 0;
}

export class CountsCache<TReviewCounts = Record<string, FolderCounts>> {
  private statsCache: StatsCacheEntry | null = null;
  private reviewCountsCache: ReviewCountsCacheEntry<TReviewCounts> | null = null;
  private queueCountsCache: QueueCountsCacheEntry | null = null;
  private buriedCleanupAt = 0;

  constructor(bus: StudyInvalidationBus) {
    bus.subscribe(['hierarchy', 'schedule', 'dependencies', 'settings'], () => {
      this.invalidate();
    });
  }

  invalidate(preserve?: { queueCounts?: boolean; stats?: boolean }): void {
    if (!preserve?.stats) this.statsCache = null;
    this.reviewCountsCache = null;
    if (!preserve?.queueCounts) this.queueCountsCache = null;
  }

  getStats(now: number, dayStart: number, stamp?: string, blockedJson?: string): StatsCacheEntry | null {
    const entry = this.statsCache;
    if (!entry || entry.dayStart !== dayStart) return null;
    if (entry.incremental) {
      if (
        stamp !== undefined &&
        entry.stamp === stamp &&
        blockedJson !== undefined &&
        entry.blockedJson === blockedJson &&
        entry.nextBoundaryAt !== undefined &&
        now < entry.nextBoundaryAt
      ) {
        return entry;
      }
      this.statsCache = null;
      return null;
    }
    if (now - entry.at < CACHE_TTL_MS) return entry;
    return null;
  }

  getLastStats(): StatsCacheEntry | null {
    return this.statsCache;
  }

  setStats(entry: StatsCacheEntry): void {
    this.statsCache = entry;
  }

  getReviewCounts(now: number, dayStart: number): TReviewCounts | null {
    if (this.reviewCountsCache?.dayStart === dayStart && now - this.reviewCountsCache.at < CACHE_TTL_MS) {
      return this.reviewCountsCache.value;
    }
    return null;
  }

  setReviewCounts(entry: ReviewCountsCacheEntry<TReviewCounts>): void {
    this.reviewCountsCache = entry;
  }

  getQueueCounts(
    scopeKey: string,
    blockedJson: string,
    dayStart: number,
    learnAheadMs: number,
    now: number,
    stamp: string,
  ): QueueCountsCacheEntry | null {
    const entry = this.queueCountsCache;
    if (!entry) return null;
    if (
      entry.scopeKey === scopeKey &&
      entry.blockedJson === blockedJson &&
      entry.dayStart === dayStart &&
      entry.learnAheadMs === learnAheadMs &&
      entry.stamp === stamp &&
      now < entry.nextBoundaryAt
    ) {
      return entry;
    }
    this.queueCountsCache = null;
    return null;
  }

  setQueueCounts(entry: QueueCountsCacheEntry): void {
    this.queueCountsCache = entry.totalDue >= INCREMENTAL_ENABLE_THRESHOLD ? entry : null;
  }

  applyReviewDelta(input: {
    scopeKey: string;
    preStamp: string;
    postStamp: string;
    now: number;
    dayStart: number;
    learnAheadMs: number;
    before: ReviewRowContribution | null | undefined;
    after: ReviewRowContribution | null | undefined;
  }): boolean {
    const entry = this.queueCountsCache;
    if (
      !entry ||
      entry.scopeKey !== input.scopeKey ||
      entry.stamp !== input.preStamp ||
      entry.dayStart !== input.dayStart ||
      entry.learnAheadMs !== input.learnAheadMs ||
      input.now >= entry.nextBoundaryAt
    ) {
      this.queueCountsCache = null;
      return false;
    }
    const horizon = input.now + input.learnAheadMs;
    const prev = reviewBuckets(input.before, input.now, horizon);
    const next = reviewBuckets(input.after, input.now, horizon);
    const applyDeck = (deckId: string, sign: -1 | 1, b: QueueDeckBuckets) => {
      let cur = entry.decks.get(deckId);
      if (!cur) {
        if (sign < 0) return false;
        cur = { fresh: 0, review: 0, intradayLearning: 0, dayLearning: 0 };
        entry.decks.set(deckId, cur);
      }
      cur.fresh += sign * b.fresh;
      cur.review += sign * b.review;
      cur.intradayLearning += sign * b.intradayLearning;
      cur.dayLearning += sign * b.dayLearning;
      if (cur.fresh < 0 || cur.review < 0 || cur.intradayLearning < 0 || cur.dayLearning < 0) return false;
      entry.totalDue += sign * (b.fresh + b.review + b.intradayLearning + b.dayLearning);
      return true;
    };
    if (input.before && !applyDeck(String(input.before.review_deck_id), -1, prev)) {
      this.queueCountsCache = null;
      return false;
    }
    if (input.after && !applyDeck(String(input.after.review_deck_id), 1, next)) {
      this.queueCountsCache = null;
      return false;
    }
    if (
      input.after &&
      input.after.enabled === 1 &&
      (input.after.eligible === undefined || input.after.eligible === 1)
    ) {
      const dueAt = Number(input.after.due_at);
      if (dueAt > input.now && dueAt < entry.nextBoundaryAt) entry.nextBoundaryAt = dueAt;
      const isIntra =
        (Number(input.after.stage) === 1 || Number(input.after.stage) === 3) &&
        Number(input.after.day_learning || 0) === 0;
      if (isIntra && dueAt > horizon) {
        const boundary = dueAt - input.learnAheadMs;
        if (boundary < entry.nextBoundaryAt) entry.nextBoundaryAt = boundary;
      }
      const buried = Number(input.after.buried_until || 0);
      if (buried > input.now && buried < entry.nextBoundaryAt) entry.nextBoundaryAt = buried;
    }
    entry.stamp = input.postStamp;
    if (entry.totalDue < INCREMENTAL_RELEASE_THRESHOLD) {
      this.queueCountsCache = null;
      return false;
    }
    return true;
  }

  applyReadingDelta(input: {
    preStamp: string;
    postStamp: string;
    now: number;
    dayStart: number;
    folderChain: string[];
    folderId: string | null;
    before: ReadingRowContribution | null | undefined;
    after: ReadingRowContribution | null | undefined;
  }): boolean {
    const entry = this.statsCache;
    if (
      !entry?.incremental ||
      entry.stamp !== input.preStamp ||
      entry.dayStart !== input.dayStart ||
      entry.nextBoundaryAt === undefined ||
      input.now >= entry.nextBoundaryAt
    ) {
      this.statsCache = null;
      return false;
    }
    const delta = isReadingDue(input.after, input.now) - isReadingDue(input.before, input.now);
    if (delta !== 0) {
      if (entry.total.readingDue + delta < 0) {
        this.statsCache = null;
        return false;
      }
      entry.total.readingDue += delta;
      for (const fid of input.folderChain) {
        const counts = entry.value[fid];
        if (!counts || counts.readingDue + delta < 0) {
          this.statsCache = null;
          return false;
        }
        counts.readingDue += delta;
      }
      if (input.folderId) {
        const direct = entry.direct.get(input.folderId);
        if (direct) {
          if (direct.reading + delta < 0) {
            this.statsCache = null;
            return false;
          }
          direct.reading += delta;
        } else if (delta > 0) {
          entry.direct.set(input.folderId, { new: 0, review: 0, reading: delta });
        } else {
          this.statsCache = null;
          return false;
        }
      }
    }
    if (
      input.after &&
      input.after.enabled === 1 &&
      (input.after.eligible === undefined || input.after.eligible === 1)
    ) {
      const dueAt = Number(input.after.due_at);
      if (dueAt > input.now && dueAt < entry.nextBoundaryAt) entry.nextBoundaryAt = dueAt;
      const buried = Number(input.after.buried_until || 0);
      if (buried > input.now && buried < entry.nextBoundaryAt) entry.nextBoundaryAt = buried;
    }
    entry.at = input.now;
    entry.stamp = input.postStamp;
    if (entry.total.readingDue < INCREMENTAL_RELEASE_THRESHOLD) {
      this.statsCache = null;
      return false;
    }
    return true;
  }

  shouldCleanupBuried(now: number, dayStartHour: number): boolean {
    const start = dayStartMs(now, dayStartHour);
    if (start <= this.buriedCleanupAt) return false;
    this.buriedCleanupAt = start;
    return true;
  }
}
