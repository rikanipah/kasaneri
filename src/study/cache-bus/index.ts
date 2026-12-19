/** 学习域失效总线、先修阻塞缓存与计数缓存中枢。 */
import type { PrerequisiteChange, PrerequisiteState } from '../../core/model';
import type { Repository } from '../../core/model';
import type { DeckSchedulerPool } from '../deck-scheduler';
import { CountsCache } from './counts-cache';
import { DependencyCache } from './dependency-cache';
import { type InvalidationTopic, StudyInvalidationBus } from './invalidation-bus';

export {
  CountsCache,
  INCREMENTAL_ENABLE_THRESHOLD,
  INCREMENTAL_RELEASE_THRESHOLD,
  type QueueCountsCacheEntry,
  type QueueDeckBuckets,
  type ReadingRowContribution,
  type ReviewCountsCacheEntry,
  type ReviewRowContribution,
  type StatsCacheEntry,
} from './counts-cache';
export { DependencyCache } from './dependency-cache';
export { type InvalidationListener, type InvalidationTopic, StudyInvalidationBus } from './invalidation-bus';

export class StudyCacheHub<TReviewCounts = unknown> {
  readonly bus = new StudyInvalidationBus();
  readonly dependencies: DependencyCache;
  readonly counts: CountsCache<TReviewCounts>;

  constructor(
    repository: Repository,
    store: ConstructorParameters<typeof DependencyCache>[1],
    private readonly pool: ConstructorParameters<typeof DependencyCache>[2] &
      Readonly<Pick<DeckSchedulerPool, 'invalidateLoadBalancer'>>,
    now: () => number = () => Date.now(),
  ) {
    this.dependencies = new DependencyCache(repository, store, pool, this.bus, now);
    this.counts = new CountsCache<TReviewCounts>(this.bus);
    this.bus.subscribe(['hierarchy', 'schedule', 'settings'], () => {
      this.pool.invalidateLoadBalancer();
    });
  }

  emit(topic: InvalidationTopic): void {
    this.bus.emit(topic);
  }

  invalidate(includeDependencies = true): void {
    this.invalidateCounts(includeDependencies);
    this.pool.invalidateLoadBalancer();
  }

  invalidateCounts(includeDependencies = true, preserve?: { queueCounts?: boolean; stats?: boolean }): void {
    this.counts.invalidate(preserve);
    if (includeDependencies) this.dependencies.invalidate();
  }

  blocked() {
    return this.dependencies.blocked();
  }

  blockedIds(): Set<string> {
    return this.dependencies.blockedIds();
  }

  blockedJson(): string {
    return this.dependencies.blockedJson();
  }

  rawPrerequisites(id: string) {
    return this.dependencies.rawPrerequisites(id);
  }

  prerequisites(id: string): PrerequisiteState {
    return this.dependencies.prerequisites(id);
  }

  setPrerequisite(change: PrerequisiteChange): PrerequisiteState {
    return this.dependencies.setPrerequisite(change);
  }
}
