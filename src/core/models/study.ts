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
  ascendingTodoPriority?: boolean;
  id: string;
  token: string;
  kind: 'reading' | 'fsrs';
  isTest: boolean;
  dismissed?: boolean;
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
  /** 仅只读优化动作显式启用，同批对比分数独立于旧健康检查。 */
  compareTrainingSamples?: boolean;
  includeDescendants?: boolean;
}

/** FSRS-6 时间切分健康检查启动门槛：按原生转换后的有效训练样本数判断。 */
export const FSRS_HEALTH_CHECK_SAMPLE_THRESHOLD = 300;

export type OptimizationHealthStatus =
  | 'passed'
  | 'failed'
  | 'skipped-low-samples'
  | 'unsupported-model'
  | 'error';

export type OptimizeEligibility = 'adoptable' | 'confirm-required' | 'blocked';

export type OptimizeReason =
  | 'fit-improved'
  | 'health-failed'
  | 'no-improvement'
  | 'comparison-unavailable'
  | 'health-error';

/** 同一批拟合改善与健康检查状态机的结构化结论。 */
export interface OptimizeAssessment {
  modelVersion: OptimizeRequest['modelVersion'];
  trainingItemCount: number;
  healthStatus: OptimizationHealthStatus;
  healthChecked: boolean;
  candidateLogLoss: number | null;
  baselineLogLoss: number | null;
  fitImproved: boolean;
  eligibility: OptimizeEligibility;
  reason: OptimizeReason;
}

export type TrainingSampleComparison =
  | {
      method: 'same-training-samples';
      sampleCount: number;
      status: 'compared';
      current: { logLoss: number; rmseBins: number };
      candidate: { logLoss: number; rmseBins: number };
    }
  | {
      method: 'same-training-samples';
      sampleCount: number;
      status: 'not-compared';
      reason: 'current-profile-unavailable' | 'model-mismatch' | 'invalid-weights' | 'evaluation-failed';
    };

export interface OptimizeResult {
  trainingItemCount: number;
  weights: number[];
  reviewCount: number;
  cardCount: number;
  durationMs: number;
  evaluation: { logLoss: number; rmseBins: number } | null;
  currentEvaluation: { logLoss: number; rmseBins: number } | null;
  comparison?: TrainingSampleComparison;
  assessment?: OptimizeAssessment;
  /** 仅批量写入动作返回：本组是否实际写入了牌组或全局默认配置。 */
  applied?: boolean;
}

export interface DowngradedPrerequisiteUndo {
  prerequisiteId: string;
  dependentId: string;
  origin: string;
  dependentAnchor: string | null;
  prerequisiteAnchor: string | null;
  relatedParentId: string;
  relatedChildId: string;
  existedRelated: boolean;
  previousRelatedRole: 'parent' | 'child' | 'sibling' | null;
  previousRelatedSourceId: string | null;
  previousRelatedAnchor: string | null;
}

export interface KindChangeUndoSnapshot {
  id: string;
  previousKind: 'topic' | 'material' | 'cloze';
  afterKind: 'topic' | 'material' | 'cloze';
  afterRevision: number;
  previousAnchorHighlight: string | null;
  mergedContent?: {
    readingPointsHash?: string;
    content: string;
    answer: string;
    documents?: {
      content: { text: string; objects: Array<{ at: number; embed: unknown }> };
      answer: { text: string; objects: Array<{ at: number; embed: unknown }> };
    };
  };
  movedNodeAnchors: Array<{ childId: string; beforeAnchor: string }>;
  movedRelatedAnchors: Array<{ parentId: string; childId: string; beforeAnchor: string }>;
  downgradedPrerequisites: DowngradedPrerequisiteUndo[];
  beforeSchedule: unknown;
  afterSchedule: unknown;
  todoTransitionId?: string;
  holdEventId?: string;
  clearEventId?: string | null;
}
