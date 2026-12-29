/** 学习统计聚合与图表渲染共享的纯值对象契约。 */
import type { PrerequisiteState } from './relations';

export interface TodayDetail {
  answerCount: number;
  answerMillis: number;
  missingTime?: boolean;
  missingCount?: number;
  filteredCount: number;
  correctCount: number;
  matureCount: number;
  matureCorrect: number;
  learnCount: number;
  reviewCount: number;
  relearnCount: number;
}

export interface FutureDueData {
  days: Record<string, number>;
  haveBacklog: boolean;
  dailyLoad: number;
}

export interface ReviewDayBucket {
  filtered: number;
  missingTime?: boolean;
  missingCount?: number;
  learn: number;
  relearn: number;
  young: number;
  mature: number;
}

export interface ReviewsData {
  count: Record<string, ReviewDayBucket>;
  time: Record<string, ReviewDayBucket>;
}

export interface CardCountSet {
  newCards: number;
  learn: number;
  relearn: number;
  young: number;
  mature: number;
  suspended: number;
  buried: number;
  total: number;
}

export interface CardCountsData {
  excludingInactive: CardCountSet;
  includingInactive: CardCountSet;
}

export interface TodoCountSet {
  fresh: number;
  regular: number;
  pausedCloze: number;
  completed: number;
  hold: number;
  buried: number;
  total: number;
}

export interface TodoCountsData {
  excludingInactive: TodoCountSet;
  includingInactive: TodoCountSet;
}

export interface DistributionData {
  bins: Record<string, number>;
  median: number | null;
  sampled: boolean;
  total: number;
}

export interface RetrievabilityData {
  unavailable: number;
  bins: Record<string, number>;
  average: number | null;
  estimatedKnown: number | null;
  total: number;
}

export interface TrueRetentionBucket {
  youngPassed: number;
  youngFailed: number;
  maturePassed: number;
  matureFailed: number;
}

export interface TrueRetentionData {
  today: TrueRetentionBucket;
  yesterday: TrueRetentionBucket;
  week: TrueRetentionBucket;
  month: TrueRetentionBucket;
  year: TrueRetentionBucket;
  allTime: TrueRetentionBucket;
}

export interface HourStat {
  total: number;
  correct: number;
}

export interface HourlyBreakdownData {
  oneMonth: HourStat[];
  threeMonths: HourStat[];
  oneYear: HourStat[];
  allTime: HourStat[];
}

export interface ButtonGroupCounts {
  filtered: [number, number, number, number];
  missingTime?: boolean;
  durationMs: Record<'learning' | 'young' | 'mature' | 'filtered', number | null>;
  learning: [number, number, number, number];
  young: [number, number, number, number];
  mature: [number, number, number, number];
}

export interface AnswerButtonsData {
  oneMonth: ButtonGroupCounts;
  threeMonths: ButtonGroupCounts;
  oneYear: ButtonGroupCounts;
  allTime: ButtonGroupCounts;
}

export interface AddedDaysData {
  days: Record<string, number>;
  total: number;
}

export interface AnkiStatsExtra {
  daily: Array<{ day: string; answers: number; forgot: number }>;
  ratings: Array<{ rating: number; count: number }>;
  buttons: { again: number; hard: number; good: number; easy: number };
  hourly: Array<{ label: string; count: number }>;
  today: { review: number; learning: number };
  studiedDays: number;
  intervalBuckets: Array<{ label: string; count: number }>;
  stabilityBuckets: Array<{ label: string; count: number }>;
  difficultyBuckets: Array<{ label: string; count: number }>;
}

export interface AnkiStatsPayload {
  span: 'year' | 'all';
  todayDetail: TodayDetail;
  futureDue: FutureDueData;
  studyToday: string;
  calendar: Record<string, number>;
  reviews: ReviewsData;
  cardCounts: CardCountsData;
  intervals: DistributionData;
  stability: DistributionData;
  difficulty: DistributionData;
  retrievability: RetrievabilityData;
  trueRetention: TrueRetentionData;
  hourlyBreakdown: HourlyBreakdownData;
  answerButtons: AnswerButtonsData;
  addedDays: AddedDaysData;
  decks: Array<{ id: string; path: string }>;
}

export interface CardInfoHistoryRow {
  id: string;
  category: 'review' | 'todo' | 'operation';
  groupId?: string | null;
  at: number;
  kind: string;
  label?: string;
  rating: number;
  type: number | null;
  intervalDays: number | null;
  stability: number | null;
  difficulty: number | null;
  seconds: number | null;
  undone: boolean;
}

export type CardCurveCursor = {
  at: number;
  id: string;
};

export interface CardCurvePoint extends CardCurveCursor {
  rating: number;
  source: 'replay' | 'snapshot' | 'gap' | 'excluded';
  until: number;
  probabilities: number[];
  stability: number | null;
  difficulty: number | null;
}

export interface CardCurvePage {
  curveHistory: CardCurvePoint[];
  curveCursor: CardCurveCursor | null;
}

export type CardInfoInput = {
  category?: 'all' | 'review' | 'todo' | 'operation';
  id: string;
  offset?: number;
  horizon?: number;
  curveCursor?: CardCurveCursor | null;
};

export interface CardInfoPayload extends CardCurvePage {
  curvePreview?: Array<{ days: number; probability: number }>;
  simulation?: CardCurvePoint[];
  forecastAt: number;
  id: string;
  title: string;
  path: string;
  kind: string;
  prerequisites?: PrerequisiteState;
  tags: string[];
  leechCount?: number;
  laterCount?: number;
  reviewEnabled: boolean;
  pushEnabled: boolean;
  reviewCount: number | null;
  priority: number | null;
  pushDueAt: number | null;
  pushIntervalMs: number | null;
  pushReps: number | null;
  pushLastReadAt: number | null;
  dueAt: number | null;
  intervalDays: number | null;
  elapsedDays: number | null;
  memoryGap: 'missing-fast' | 'history-gap' | null;
  retrievability: number | null;
  firstReviewAt: number | null;
  latestReviewAt: number | null;
  totalSeconds: number | null;
  averageSeconds: number | null;
  createdAt: number;
  updatedAt: number;
  settings: { fsrsVersion: string; desiredRetention: number };
  state: {
    reps: number;
    lapses: number;
    stability: number | null;
    difficulty: number | null;
    scheduledDays: number | null;
    lastReviewAt: string | number | null;
  } | null;
  total: number;
  history: CardInfoHistoryRow[];
  curve: Array<{ days: number; probability: number }>;
}

export interface ReadingStatsPayload {
  title: string;
  folders: Array<{ id: string; path: string }>;
  todayDetail: {
    actionCount?: number;
    readCount?: number;
    laterCount?: number;
    soonCount?: number;
    doneCount?: number;
  };
  studyToday: string;
  calendar: Record<string, number>;
  todoCounts?: TodoCountsData;
  summary: Record<string, number>;
  actions: Array<{ count: number }>;
  read: number;
  later: number;
  done: number;
  studiedDays: number;
  forecast: Array<{ day: string; count: number }>;
  daily: Array<{ day: string; actions: number; reads: number }>;
}
