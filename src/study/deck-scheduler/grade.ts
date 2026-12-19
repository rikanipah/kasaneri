/** 共享评分预览与最终排程计算，提交状态及评分日志。 */
import { todoOrigin } from '../../core/todo-cycle';
import type { Material } from '../../core/model';
import { offsetStudyDayStart } from '../../core/study-day';
import { profileKey } from '../../folders/decks';
import {
  calculateSingleGrade,
  type ComputeScheduleParams,
  parseReviewCardState,
  previewCardGrades,
  stepTextToMs,
} from './fsrs-adapter';
import type { DeckSchedulerPool } from './profile-pool';
import type { StudyStore } from '../store';

export { stepTextToMs };

export interface GradeRow {
  review_deck_id?: unknown;
  algorithm_version?: unknown;
  state?: unknown;
  learning_step?: unknown;
  stage?: unknown;
  enabled?: unknown;
  due_at?: unknown;
}

type GradePool = Readonly<Pick<DeckSchedulerPool, 'schedulerForDeck' | 'reviewIntervalDays'>> & {
  getProfiles(): { resolve(deckId: string): Readonly<ComputeScheduleParams['profile']> };
  getSettings(): ComputeScheduleParams['settings'];
};

/** 预览与单档计算只取配置、调度器和间隔，不持有写入端口。 */
export interface GradePreviewContext {
  readonly pool: GradePool;
}

export interface GradeContext {
  readonly store: Readonly<Pick<StudyStore, 'writeFsrsGradeResult'>>;
  readonly pool: Omit<GradePool, 'getSettings'> &
    Readonly<Pick<DeckSchedulerPool, 'adjustLoadBalance'>> & {
      getSettings(): ComputeScheduleParams['settings'] &
        Parameters<typeof todoOrigin>[0] & {
          readonly newCardWaitDays: number;
        };
    };
}

export interface FsrsGradeInput {
  repeatState?: string;
  node: Material;
  before: GradeRow;
  rating: 1 | 2 | 3 | 4;
  now: number;
  eventId: string;
  details: object;
}

export function previewFsrsGrades(
  context: GradePreviewContext,
  input: Pick<FsrsGradeInput, 'node' | 'before' | 'now' | 'repeatState'>,
  repeatAgain?: string,
) {
  const reviewDeckId = String(input.before.review_deck_id);
  const profile = context.pool.getProfiles().resolve(reviewDeckId);
  return previewCardGrades(
    {
      repeatState: input.repeatState,
      node: input.node,
      reviewDeckId,
      algorithmVersion: String(input.before.algorithm_version),
      stateJson: String(input.before.state),
      beforeLearningStep: Number(input.before.learning_step ?? 0),
      now: input.now,
      settings: context.pool.getSettings(),
      profile,
      scheduler: context.pool.schedulerForDeck(reviewDeckId),
      reviewIntervalDays: (node, deckId, algorithmIntervalDays, minimumDays, maximumDays, now, reps) =>
        context.pool.reviewIntervalDays(node, deckId, algorithmIntervalDays, minimumDays, maximumDays, now, reps),
    },
    repeatAgain,
  );
}

export function calculateFsrsGrade(
  context: GradePreviewContext,
  input: Pick<FsrsGradeInput, 'node' | 'before' | 'rating' | 'now' | 'repeatState'>,
) {
  const reviewDeckId = String(input.before.review_deck_id);
  const profile = context.pool.getProfiles().resolve(reviewDeckId);
  return calculateSingleGrade({
    repeatState: input.repeatState,
    node: input.node,
    reviewDeckId,
    algorithmVersion: String(input.before.algorithm_version),
    stateJson: String(input.before.state),
    beforeLearningStep: Number(input.before.learning_step ?? 0),
    rating: input.rating,
    now: input.now,
    settings: context.pool.getSettings(),
    profile,
    scheduler: context.pool.schedulerForDeck(reviewDeckId),
    reviewIntervalDays: (node, deckId, algorithmIntervalDays, minimumDays, maximumDays, now, reps) =>
      context.pool.reviewIntervalDays(node, deckId, algorithmIntervalDays, minimumDays, maximumDays, now, reps),
  });
}

export function applyFsrsGrade(context: GradeContext, input: FsrsGradeInput) {
  const { node, before, rating, now, eventId, details } = input;
  const reviewDeckId = String(before.review_deck_id);
  const profile = context.pool.getProfiles().resolve(reviewDeckId);
  const lapsesBefore = Number(parseReviewCardState(String(before.algorithm_version), String(before.state)).lapses ?? 0);
  const { scheduled, revlog } = calculateFsrsGrade(context, input);
  const version = 'ts-fsrs/6.0.0:' + (profile.fsrsVersion || 'FSRS-6');
  const settings = context.pool.getSettings();
  const waitDays = Math.max(0, Math.round(Number(settings.newCardWaitDays) || 0));
  const pauseDueAt = offsetStudyDayStart(now, settings.dayStartHour, waitDays);
  context.pool.adjustLoadBalance(profileKey(profile), before.stage, before.enabled, before.due_at, -1);
  const { reviewEnabled, pauseChange } = context.store.writeFsrsGradeResult({
    nodeId: node.id,
    reviewDeckId,
    profile,
    rating,
    now,
    eventId,
    version,
    beforeStateJson: String(before.state),
    afterStateJson: scheduled.serializedState,
    dueAt: scheduled.dueAtMs,
    stage: scheduled.nextStage,
    dayLearning: scheduled.dayLearning,
    learningStep: scheduled.learningStep,
    lapsesBefore,
    lapsesAfter: scheduled.lapses,
    revlog,
    details: input.repeatState ? { ...details, shortTermRepeat: true } : details,
    pauseDueAt,
    pauseOrigin: todoOrigin(settings, true),
  });
  context.pool.adjustLoadBalance(profileKey(profile), scheduled.nextStage, reviewEnabled, scheduled.dueAtMs, 1);
  return pauseChange;
}
