/** 检测卡复习会话状态机类型与环境端口定义。 */
import type { StudyAnalytics } from '../analytics';
import type { StudyCacheHub } from '../cache-bus';
import type { DeckSchedulerPool } from '../deck-scheduler';
import type { StudyLifecycle } from '../lifecycle';
import type { StudyStore } from '../store';
import type { WholeShortTerm } from './short-term';

export interface ReviewSessionState {
  wholeShortTerm?: WholeShortTerm;
  shortUndo?: Map<string, WholeShortTerm | undefined>;
  id: string;
  mode: 'cards';
  folderId: string | null;
  queue: string[];
  current: string | null;
  token: string;
  completed: number;
  history: string[];
  submitted: Set<string>;
  shownAt: number;
  postponed: number;
  dayStart: number;
}

export type ReviewSubmission = { sessionId: string; token: string; revision: number };

export interface ReviewSessionEnv {
  store: StudyStore;
  pool: DeckSchedulerPool;
  cacheHub: StudyCacheHub;
  lifecycle: StudyLifecycle;
  analytics: StudyAnalytics;
  now: () => number;
}

export interface ReadonlyReviewSessionView {
  readonly id: string;
  readonly mode: 'cards';
  readonly folderId: string | null;
  readonly queue: readonly string[];
  readonly current: string | null;
  readonly history: readonly string[];
}
