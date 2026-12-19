/** 学习统计、每日额度、工作负载模拟与 FSRS 参数优化子包。 */
import type { ReadingFolderCounts, StudyActionContracts } from '../../core/action-contracts-study';
import { t } from '../../core/i18n';
import { isReviewDeckId } from '../../core/model';
import type { CardInfoInput, FolderCounts } from '../../core/model';
import { dayStartMs } from '../../core/study-day';
import { buildReadingQueue } from '../../reading/queue';
import { INCREMENTAL_ENABLE_THRESHOLD, type StudyCacheHub } from '../cache-bus';
import { DeckSchedulerPool } from '../deck-scheduler';
import type { StudyLifecycle } from '../lifecycle';
import {
  hasActiveReviewDeck,
  inStudyTransaction,
  loadBalanceStamp,
  queryNextReadingBoundary,
  queryNextReviewBoundary,
  type StudyStore,
} from '../store';
import { dailySlots, hasDailyQuota, type QuotaContext } from '../queue';
import { estimateMinimumRetention } from './minimum-retention';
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
  optimizationGlobalSummary,
  optimizationFingerprint,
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
      cacheHub,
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
    const repo = this.env.store.repository;
    const standalone = !inStudyTransaction(repo);
    const blockedJson = this.env.cacheHub.blockedJson();
    const stamp = standalone ? loadBalanceStamp(repo) : undefined;
    const cached = this.env.cacheHub.counts.getStats(now, dayStart, stamp, blockedJson);
    if (cached) return cached.value;
    const computed = computeCounts(this.statsContext());
    if (standalone && computed.total.readingDue >= INCREMENTAL_ENABLE_THRESHOLD) {
      const readBoundary = queryNextReadingBoundary(repo, now);
      const revBoundary =
        computed.total.fsrsDue > 0 ? queryNextReviewBoundary(repo, now, now + this.env.learnAheadMs()) : Infinity;
      this.env.cacheHub.counts.setStats({
        at: now,
        dayStart,
        ...computed,
        incremental: true,
        stamp: loadBalanceStamp(repo),
        nextBoundaryAt: Math.min(readBoundary, revBoundary),
        blockedJson,
      });
    } else {
      this.env.cacheHub.counts.setStats({ at: now, dayStart, ...computed });
    }
    return computed.value;
  }

  folderCountSummary(
    getActive: () => { mode: 'cards' | 'reading'; folderId: string | null },
    readingFolderId: string | null,
  ): ReadingFolderCounts {
    const counts = this.counts();
    const available = availableByFolder(
      this.statsContext(),
      dailySlots(this.quotaContext(getActive), 'all'),
      this.env.cacheHub.counts.getLastStats()!.direct,
    );
    const folders = Object.fromEntries(
      Object.entries(counts).map(([id, count]) => {
        const limit = available.get(id);
        return [id, limit ? { ...count, new: limit.new, review: limit.review, readingDue: limit.reading } : count];
      }),
    );
    // 父目录已含子目录，全部待办还受当天总额度约束，不能从树上累加。
    return { folders, readingDue: available.get(readingFolderId)?.reading ?? 0 };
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

  cardInfo(input: CardInfoInput) {
    return cardInfo(this.statsContext(), input);
  }

  statistics(input: Parameters<typeof statistics>[1] = {}) {
    if (input.query?.trim()) this.env.store.repository.flushFtsDirty();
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
    if (input.query?.trim()) this.env.store.repository.flushFtsDirty();
    const result = readingStatistics(context, input);
    return {
      ...result,
      summary: { ...result.summary, availableToday: available.get(input.folderId ?? null)?.reading ?? 0 },
    };
  }

  simulateWorkload(folderId: string | null) {
    return simulateWorkload(this.statsContext(), folderId);
  }

  /** 只读当前生效值。牌组不存在时禁止将请求降级为全局默认估算。 */
  async minimumRetention(folderId: string | null): Promise<StudyActionContracts['minimumRetention']['output']> {
    const profiles = this.env.pool.getProfiles();
    if (
      folderId !== null &&
      (typeof folderId !== 'string' ||
        !isReviewDeckId(folderId) ||
        !profiles.folders.has(folderId) ||
        !hasActiveReviewDeck(this.env.store.repository, folderId))
    )
      throw Error(t('牌组不存在或已删除。'));
    return estimateMinimumRetention(structuredClone(profiles.resolve(folderId)));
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

  readingCandidates(folderId: string | null, deferred?: ReadonlySet<string>, probeOtherThan?: string): string[] {
    const { store, pool, now } = this.env;
    const settings = pool.getSettings();
    const quotaContext = this.quotaContext(() => ({ mode: 'reading', folderId }));
    const slots = dailySlots(quotaContext);
    return buildReadingQueue(
      {
        repository: store.repository,
        settings,
        now: now(),
        hasDailyQuota: targetFolderId => hasDailyQuota(quotaContext, String(targetFolderId), 1, slots),
      },
      folderId,
      deferred,
      probeOtherThan,
    );
  }
}
