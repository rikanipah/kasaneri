/** 学习统计、每日额度、工作负载模拟与 FSRS 参数优化子包。 */
import type { FolderCounts } from '../../core/model';
import { dayStartMs } from '../../core/study-day';
import type { StudyCacheHub } from '../cache-bus';
import { DeckSchedulerPool, parseReviewCardState } from '../deck-scheduler';
import type { StudyLifecycle } from '../lifecycle';
import type { StudyStore } from '../store';
import { buildQueue, dailySlots, hasDailyQuota, type QueueContext, type QuotaContext } from '../queue';
import {
  availableByFolder,
  cardInfo,
  computeCounts,
  computeReviewDeckCounts,
  readingStatistics,
  simulateWorkload,
  type StatsContext,
  statistics,
} from './stats';

export {
  computeMinimumRecommendedRetention,
  listOptimizationDecks,
  MIN_OPTIMIZATION_REVIEWS,
  type OptimizeResult,
  optimizeParameters,
  retentionReport,
  validRecall,
} from './optimizer';
export {
  type DailySlots,
  dailySlots,
  deckChain,
  hasDailyQuota,
  type QuotaContext,
  quotaChain,
  scheduledIntervalDays,
} from '../queue';
export {
  availableByFolder,
  cardInfo,
  computeCounts,
  computeReviewDeckCounts,
  readingStatistics,
  simulateWorkload,
  type StatsContext,
  statistics,
} from './stats';
export {
  computeAnkiStats,
  type FutureDueData,
  type ReviewDayBucket,
  type StatsFilter,
  studyDayDateKey,
  type TodayDetail,
} from './stats-graphs';

export interface AnalyticsEnv {
  store: StudyStore;
  pool: DeckSchedulerPool;
  cacheHub: StudyCacheHub<ReturnType<typeof computeReviewDeckCounts>>;
  lifecycle: StudyLifecycle;
  now: () => number;
  learnAheadMs: () => number;
}

export class StudyAnalytics {
  constructor(private readonly env: AnalyticsEnv) {}

  statsContext(): StatsContext {
    const { store, pool, cacheHub, now, learnAheadMs } = this.env;
    return {
      store,
      pool,
      cacheHub: cacheHub as StudyCacheHub<unknown>,
      now: () => now(),
      learnAheadMs: () => learnAheadMs(),
    };
  }

  counts(): Record<string, FolderCounts> {
    const now = this.env.now();
    const dayStartHour = this.env.pool.getSettings().dayStartHour;
    if (this.env.cacheHub.counts.shouldCleanupBuried(now, dayStartHour)) {
      this.env.lifecycle.cleanupExpiredBuriedTags(now);
    }
    const dayStart = dayStartMs(now, dayStartHour);
    const cached = this.env.cacheHub.counts.getStats(now, dayStart);
    if (cached) return cached.value;
    const computed = computeCounts(this.statsContext());
    this.env.cacheHub.counts.setStats({ at: now, dayStart, ...computed });
    return computed.value;
  }

  folderCounts(getActive: () => { mode: 'cards' | 'reading'; folderId: string | null }): Record<string, FolderCounts> {
    const counts = this.counts();
    const available = availableByFolder(
      this.statsContext(),
      dailySlots(this.quotaContext(getActive), 'all'),
      this.env.cacheHub.counts.getLastStats()!.direct,
    );
    return Object.fromEntries(
      Object.entries(counts).map(([id, count]) => {
        const limit = available.get(id);
        return [id, limit ? { ...count, new: limit.new, review: limit.review, readingDue: limit.reading } : count];
      }),
    );
  }

  reviewDeckCounts(getActive: () => { mode: 'cards' | 'reading'; folderId: string | null }) {
    const now = this.env.now();
    const dayStartHour = this.env.pool.getSettings().dayStartHour;
    if (this.env.cacheHub.counts.shouldCleanupBuried(now, dayStartHour)) {
      this.env.lifecycle.cleanupExpiredBuriedTags(now);
    }
    const dayStart = dayStartMs(now, dayStartHour);
    const cached = this.env.cacheHub.counts.getReviewCounts(now, dayStart);
    if (cached) return cached;
    const value = computeReviewDeckCounts(this.statsContext(), dailySlots(this.quotaContext(getActive), 'cards'));
    this.env.cacheHub.counts.setReviewCounts({ at: now, dayStart, value });
    return value;
  }

  cardInfo(input: { id: string; offset?: number; horizon?: number }) {
    return cardInfo(this.statsContext(), input);
  }

  statistics(input: Parameters<typeof statistics>[1] = {}) {
    return statistics(this.statsContext(), input);
  }

  readingStatistics(
    getActive: () => { mode: 'cards' | 'reading'; folderId: string | null },
    input: Parameters<typeof readingStatistics>[1] = {},
  ) {
    this.counts();
    const context = this.statsContext();
    const available = availableByFolder(
      context,
      dailySlots(this.quotaContext(getActive), 'all'),
      this.env.cacheHub.counts.getLastStats()!.direct,
    );
    const result = readingStatistics(context, input);
    return {
      ...result,
      summary: { ...result.summary, availableToday: available.get(input.folderId ?? null)?.reading ?? 0 },
    };
  }

  simulateWorkload(folderId: string | null) {
    return simulateWorkload(this.statsContext(), folderId);
  }

  quotaContext(getActive: () => { mode: 'cards' | 'reading'; folderId: string | null }): QuotaContext {
    const { store, pool, now } = this.env;
    return {
      repository: store.repository,
      settings: pool.getSettings(),
      profiles: pool.getProfiles(),
      now: () => now(),
      active: getActive,
    };
  }

  hasQuotaFor(
    active: { mode: 'cards' | 'reading'; folderId: string | null },
    deckId: string | null,
    stage: number,
    dueAt: number,
    dayLearning: number,
  ): boolean {
    return hasDailyQuota(
      this.quotaContext(() => active),
      deckId,
      stage,
      undefined,
      dueAt,
      dayLearning,
    );
  }

  readingSessionCounts(folderId: string | null) {
    const byFolder = this.counts();
    const quota = this.quotaContext(() => ({ mode: 'reading', folderId }));
    const slots = dailySlots(quota);
    const counts = folderId ? byFolder[folderId] : this.env.cacheHub.counts.getLastStats()!.total;
    const available = availableByFolder(
      this.statsContext(),
      slots,
      this.env.cacheHub.counts.getLastStats()!.direct,
    ).get(folderId);
    return {
      new: counts?.new ?? 0,
      learning: counts?.learning ?? 0,
      review: counts?.review ?? 0,
      readingDue: available?.reading ?? 0,
    };
  }

  readingCandidates(folderId: string | null): string[] {
    const { store, pool, cacheHub, now } = this.env;
    const queueContext: QueueContext = {
      repository: store.repository,
      settings: pool.getSettings(),
      profiles: pool.getProfiles(),
      now: () => now(),
      active: () => ({ mode: 'reading', folderId }),
      blockedJson: () => cacheHub.blockedJson(),
      card: row => parseReviewCardState(String(row.algorithm_version), String(row.state)),
      deckScheduler: id => pool.schedulerForDeck(id),
    };
    return buildQueue(queueContext);
  }
}
