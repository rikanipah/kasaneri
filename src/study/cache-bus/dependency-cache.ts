/** 先修依赖与阻塞集合缓存，订阅总线事件自动失效。 */
import type { PrerequisiteChange, PrerequisiteState } from '../../core/model';
import type { Repository } from '../../core/model';
import { CardDependencies } from '../prerequisites';
import type { DeckSchedulerPool } from '../deck-scheduler';
import type { StudyStore } from '../store';
import type { StudyInvalidationBus } from './invalidation-bus';

type LocationReader = {
  readonly queryCardLocation: (
    id: string,
  ) => Readonly<Pick<NonNullable<ReturnType<StudyStore['queryCardLocation']>>, 'reviewDeckId'>> | undefined;
};
type DependencySettings = {
  readonly getSettings: () => Readonly<Pick<ReturnType<DeckSchedulerPool['getSettings']>, 'dayStartHour'>>;
  readonly resolveDeck: (
    id: string | null,
  ) => Readonly<Pick<ReturnType<DeckSchedulerPool['resolveDeck']>, 'prerequisiteReviewDays'>>;
};

export class DependencyCache {
  private readonly dependencies: CardDependencies;
  private cache: { ids: Set<string>; json: string } | null = null;

  constructor(
    repository: Repository,
    store: LocationReader,
    pool: DependencySettings,
    private readonly bus: StudyInvalidationBus,
    now: () => number = () => Date.now(),
  ) {
    this.dependencies = new CardDependencies(
      repository,
      (id, location) => {
        const row = location ?? store.queryCardLocation(id);
        const settings = pool.getSettings();
        const review = pool.resolveDeck(row?.reviewDeckId ? String(row.reviewDeckId) : null);
        return {
          reviewDays: review.prerequisiteReviewDays,
          dayStartHour: settings.dayStartHour,
        };
      },
      now,
    );
    // 浏览与统计查询共用当前库的先修缓存，避免重复计算依赖图。
    repository.catalog.blockedJson = () => this.blockedJson();
    this.bus.subscribe(['dependencies', 'schedule', 'hierarchy', 'settings'], () => {
      this.cache = null;
    });
  }

  invalidate(): void {
    this.cache = null;
  }

  blocked(): { ids: Set<string>; json: string } {
    if (!this.cache) {
      const ids = this.dependencies.blocked();
      this.cache = { ids, json: JSON.stringify([...ids]) };
    }
    return this.cache;
  }

  blockedIds(): Set<string> {
    return this.blocked().ids;
  }

  blockedJson(): string {
    return this.blocked().json;
  }

  rawPrerequisites(id: string) {
    return this.dependencies.prerequisites(id);
  }

  mastered(id: string): boolean {
    return this.dependencies.mastered(id);
  }

  prerequisites(id: string): PrerequisiteState {
    const blocked = this.blockedIds();
    return {
      blocked: blocked.has(id),
      cards: this.dependencies.list(id).map(card => ({ ...card, blocked: blocked.has(card.id) })),
    };
  }

  setPrerequisite(change: PrerequisiteChange): PrerequisiteState {
    this.dependencies.setOverride(change.id, change.prerequisiteId, change.mode, change.expected);
    this.bus.emit('dependencies');
    return this.prerequisites(change.id);
  }
}
