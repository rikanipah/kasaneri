/** 定义学习会话、牌组配置、FSRS 排程值对象与参数优化契约。 */
import type { ReviewSettings } from '../settings';

export interface FolderCounts {
  new: number;
  learning: number;
  review: number;
  readingDue: number;
  fsrsDue: number;
}

/** 每日额度：还剩多少张新卡 / 复习卡 / 待办卡。Infinity＝不限。 */
export type DailySlots = { new: number; review: number; reading: number };

export interface StudyItem {
  id: string;
  token: string;
  kind: 'reading' | 'fsrs';
  isTest: boolean;
  title: string;
  state: 'new' | 'learning' | 'review';
  priority: number;
  revision: number;
  preview: Array<{ rating: 1 | 2 | 3 | 4; dueAt: number; days?: number }>;
  pushPreview?: { read: number; later: number; readDays?: number; laterDays?: number };
}

export interface StudySnapshot {
  sessionId: string;
  folderId: string | null;
  folderTitle: string;
  mode: 'cards' | 'reading';
  item: StudyItem | null;
  completed: number;
  canUndo: boolean;
  nextDueAt: number | null;
  pauseUndoStale?: boolean;
  postponed: number;
  counts: { new: number; learning: number; review: number; readingDue: number };
}

export interface DeckConfiguration {
  folderId: string;
  title: string;
  path: string;
  inheritedFrom: string;
  overrides: Partial<ReviewSettings> | null;
  inherited: ReviewSettings;
  effective: ReviewSettings;
}

export interface AgainChildSelection {
  id: string;
  revision: number;
}

export interface AgainChildCandidate extends AgainChildSelection {
  title: string;
  dueAt: number;
}

export interface ScheduledReviewCard {
  nextStage: 0 | 1 | 2 | 3;
  learningStep: number;
  dayLearning: 0 | 1;
  dueAtMs: number;
  finalIntervalDays: number;
  serializedState: string;
  reps: number;
  lapses: number;
  stability: number;
  difficulty: number;
}

export interface OptimizeRequest {
  folderId: string | null;
  modelVersion: 'FSRS-6' | 'FSRS-7';
  enableShortTerm: boolean;
  currentWeights: number[] | null;
  evaluate?: boolean;
}

export interface OptimizeResult {
  trainingItemCount: number;
  weights: number[];
  reviewCount: number;
  cardCount: number;
  durationMs: number;
  evaluation: { logLoss: number; rmseBins: number } | null;
  currentEvaluation: { logLoss: number; rmseBins: number } | null;
}
