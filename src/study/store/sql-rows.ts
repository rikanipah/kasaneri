/** 学习域 SQL 查询返回行与操作快照强类型定义。 */

export type OptimizationRow = {
  node_id: string;
  reviewed_at: number;
  rating: number;
  before_state: string;
  details: string | null;
};

export type RetentionReportRow = {
  at: number;
  rating: number;
  lastReview: number | null;
  ankiLastIvl: number | null;
  ankiType: number | null;
  difficulty: number | null;
};

export type ClozeStatsRow = {
  stabilityFast: number | null;
  id: string;
  createdAt: string;
  createdAtMs?: number | null;
  enabled: number | null;
  stage: number | null;
  dueAt: number | null;
  buriedUntil: number | null;
  dayLearning: number | null;
  scheduledDays: number | null;
  stability: number | null;
  difficulty: number | null;
  lastReviewAt: number | null;
  reviewDeckId: string | null;
  algorithm_version: string | null;
  finalIntervalDays: number | null;
  stateDueAt: number | null;
};

export type FolderReviewCountRow = {
  folder_id: string | null;
  fresh: number;
  learning: number;
  review: number;
  fsrsDue: number;
};

export type FolderReadingCountRow = {
  folder_id: string | null;
  readingDue: number;
};

export type ReviewDeckTotalRow = {
  deckId: string;
  total: number;
};

export type DeckReviewCountRow = {
  deckId: string;
  fresh: number;
  review: number;
  intradayLearning: number;
  dayLearning: number;
  due: number;
};

export type CardInfoHistoryRow = {
  category: 'review' | 'todo' | 'operation';
  groupId: string | null;
  source: string;
  id: string;
  at: number;
  rating: number | null;
  details: string | null;
  before_state: string;
  after_state: string;
  undone_at: number | null;
};

export type CardInfoAggregateRow = {
  firstReview: number | null;
  lastReview: number | null;
  live: number;
};

export type CardReviewRow = {
  node_id: string;
  enabled: number;
  due_at: number;
  stage: number;
  state: string;
  day_learning: number;
  learning_step: number;
  algorithm_version: string;
  review_deck_id: string;
  revision: number;
};

export type CardReadingRow = {
  node_id: string;
  enabled: number;
  due_at: number;
  interval_ms: number;
  reps: number;
  last_read_at: number | null;
  buried_until: number;
  reading_position: number;
  revision: number;
};

export type StatisticsSummaryRow = {
  total: number;
  tests: number;
  newCards: number;
  learned: number;
  pushing: number;
  suspended: number;
  leeches: number;
};

export type ReadingStatisticsSummaryRow = {
  total: number;
  topics: number;
  materials: number;
  pushing: number;
  stopped: number;
  completed: number;
  eligible: number;
  dueToday: number;
};

export type SimulationCardRow = {
  id: string;
  state: string;
  due_at: number;
  stage: number;
  algorithm_version: string;
  review_deck_id: string;
};

export type SimulationHistoryRow = {
  review_deck_id: string;
  rating: number;
  count: number;
};

export type QueueCountByDeckRow = {
  id: string;
  fresh: number;
  review: number;
  intradayLearning: number;
  dayLearning: number;
};

export type QueueCandidateRow = {
  id: string;
  folder_id?: string | null;
  parent_id?: string | null;
  priority?: number | null;
  position?: number | null;
  due_at?: number;
  interval_ms?: number | null;
  reps?: number;
  last_read_at?: number | null;
  stage?: number;
  day_learning?: number;
  review_deck_id?: string;
  scheduled_days?: number;
  difficulty?: number;
  last_review_at?: number | null;
  created_at?: string | number;
  state?: string;
  algorithm_version?: string;
  final_interval_days?: number | null;
  state_due_at?: number | null;
};

export type NodeParentPriorityRow = {
  id: string;
  parent_id: string | null;
  priority: number | null;
  position?: number;
};

export type ReviewCandidateDetailRow = {
  id: string;
  created_at: string;
  state: string;
  algorithm_version: string;
};

export type DependencyMasteryRow = {
  id: string;
  kind: string;
  folderId: string | null;
  reviewDeckId: string | null;
  readingEnabled: number | null;
  readingInterval: number | null;
  readingReps: number | null;
  reviewEnabled: number | null;
  hasState: number;
  finalIntervalDays: number | null;
  stateDueAt: string | null;
  scheduledDays: number | null;
  lastReviewAt: number | null;
  dueAt: number | null;
  stage: number | null;
  buriedUntil: number | null;
  holdTag: number | null;
};

export type StudyOperationRow = {
  event_id: string;
  session_id: string;
  node_id: string;
  kind: string;
  reviewed_at: number;
  before_state: string;
  after_state: string;
  undone_at: number | null;
};

export type ScheduleTableRow = {
  node_id: string;
  enabled: number;
  due_at: number;
  interval_ms?: number;
  reps?: number;
  last_read_at?: number | null;
  buried_until?: number | null;
  reading_position?: number;
  revision: number;
  stage?: number;
  state?: string;
  day_learning?: number;
  learning_step?: number;
  algorithm_version?: string;
  review_deck_id?: string;
  updated_at?: number;
};

export type UndoOperationSnapshot = {
  _later?: { added: boolean; holdEvent?: string };
  state?: string;
  due_at?: number;
  stage?: number;
  enabled?: number;
  day_learning?: number;
  learning_step?: number;
  algorithm_version?: string;
  interval_ms?: number;
  reps?: number;
  last_read_at?: number | null;
  _leech?: boolean;
  _pendingGrade?: unknown;
  _pauseOrigin?: { before: unknown; after: unknown };
  _push?: {
    enabled: number;
    due_at: number;
    interval_ms: number;
    reps: number;
    last_read_at: number | null;
  };
  _buried?: Array<{ id: string; dueAt: number; buriedAt: number }>;
};
