/** 学习生命周期子包的最小依赖环境契约。 */
import type { StudyCacheHub } from '../cache-bus';
import type { DeckSchedulerPool } from '../deck-scheduler';
import type { StudyStore } from '../store';

export interface LifecycleEnv {
  store: StudyStore;
  pool: DeckSchedulerPool;
  cacheHub: StudyCacheHub;
  now: () => number;
  clearQueues: () => void;
}
