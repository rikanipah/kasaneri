/** 计数缓存（15 秒 TTL）与跨日自动解搁置状态管理器。 */
import type { DailySlots, FolderCounts } from '../../core/model';
import { dayStartMs } from '../../core/study-day';
import type { StudyInvalidationBus } from './invalidation-bus';

export interface StatsCacheEntry {
  at: number;
  dayStart: number;
  value: Record<string, FolderCounts>;
  total: FolderCounts;
  direct: Map<string, DailySlots>;
}

export interface ReviewCountsCacheEntry<T> {
  at: number;
  dayStart: number;
  value: T;
}

const CACHE_TTL_MS = 15000;

export class CountsCache<TReviewCounts = Record<string, FolderCounts>> {
  private statsCache: StatsCacheEntry | null = null;
  private reviewCountsCache: ReviewCountsCacheEntry<TReviewCounts> | null = null;
  private buriedCleanupAt = 0;

  constructor(bus: StudyInvalidationBus) {
    bus.subscribe(['hierarchy', 'schedule', 'dependencies', 'settings'], () => {
      this.invalidate();
    });
  }

  invalidate(): void {
    this.statsCache = null;
    this.reviewCountsCache = null;
  }

  getStats(now: number, dayStart: number): StatsCacheEntry | null {
    if (this.statsCache?.dayStart === dayStart && now - this.statsCache.at < CACHE_TTL_MS) {
      return this.statsCache;
    }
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

  shouldCleanupBuried(now: number, dayStartHour: number): boolean {
    const start = dayStartMs(now, dayStartHour);
    if (start <= this.buriedCleanupAt) return false;
    this.buriedCleanupAt = start;
    return true;
  }
}
