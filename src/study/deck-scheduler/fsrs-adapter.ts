/** 纯净 FSRS 排程适配器：解析卡态并生成不可变 ScheduledReviewCard 值对象，不原地篡改第三方返回值。 */
import type { DefaultScheduler, DefaultSchedulerCard } from 'ts-fsrs';
import { t } from '../../core/i18n';
import type { Material, ScheduledReviewCard } from '../../core/model';
import type { ReviewSettings, StudySettings } from '../../core/settings';
import { nextDayStartMs, offsetStudyDayStart, scheduledIntervalDays, studyDayInterval } from '../../core/study-day';
import { constrainedFuzzBounds, minimumReviewFuzzInterval, stableRandom } from './fuzz';

export type FsrsScheduler = Awaited<ReturnType<typeof DefaultScheduler>>;

const DAY_MS = 86400000;

interface ParsedCardJson {
  state: number;
  stability?: number;
  stabilityFast?: number;
  difficulty?: number;
  reps?: number;
  lapses?: number;
  elapsedDays?: number;
  scheduledDays?: number;
  dueAt: string | number | Date;
  lastReviewAt?: string | number | Date | null;
  learningStep?: number;
  dayLearning?: number;
}

export type ExtendedSchedulerCard = DefaultSchedulerCard<'FSRS-7'>;

export function stepTextToMs(step: string | undefined): number {
  const match = String(step ?? '').match(/^([\d.]+)\s*([smhd])$/i);
  if (!match) return 0;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return 0;
  const unit = match[2].toLowerCase() as 's' | 'm' | 'h' | 'd';
  return value * ({ s: 1000, m: 60000, h: 3600000, d: DAY_MS }[unit] ?? 0);
}

function hardFirstStepMs(steps: string[]): number {
  const first = stepTextToMs(steps[0]);
  if (!(first > 0)) return 0;
  const second = stepTextToMs(steps[1]);
  const raw = second > 0 ? Math.floor((first + second) / 2) : Math.min(Math.floor(first * 1.5), first + DAY_MS);
  return raw > DAY_MS ? Math.round(raw / DAY_MS) * DAY_MS : raw;
}

export function parseReviewCardState(algorithmVersion: string, stateJson: string): ExtendedSchedulerCard {
  if (!/^ts-fsrs\/6\.0\.0:FSRS-[67]$/.test(algorithmVersion)) {
    throw Error(t('这张卡片的复习数据来自其他算法版本，需要迁移后使用。'));
  }
  const state = JSON.parse(stateJson) as ParsedCardJson;
  const dueAt = new Date(state.dueAt);
  const lastReviewAt = state.lastReviewAt ? new Date(state.lastReviewAt) : null;
  if (!Number.isFinite(dueAt.getTime()) || (lastReviewAt && !Number.isFinite(lastReviewAt.getTime()))) {
    throw Error(t('复习日期无效。'));
  }
  return {
    ...(state as unknown as ExtendedSchedulerCard),
    stabilityFast: state.stabilityFast ?? state.stability ?? 0,
    dueAt,
    lastReviewAt,
  };
}

export interface ComputeScheduleParams {
  node: Material;
  reviewDeckId: string;
  algorithmVersion: string;
  stateJson: string;
  beforeLearningStep: number;
  rating: 1 | 2 | 3 | 4;
  now: number;
  settings: StudySettings;
  profile: ReviewSettings;
  scheduler: FsrsScheduler;
  reviewIntervalDays: (
    node: Material,
    reviewDeckId: string,
    raw: number,
    minimum: number,
    maximum: number,
    now: number,
    reps: number,
  ) => number;
  forcedMinDays?: number;
}

export interface ComputedReviewOutcome {
  scheduled: ScheduledReviewCard;
  revlog: unknown;
}

function toStage(value: number): 0 | 1 | 2 | 3 {
  if (value === 1 || value === 2 || value === 3) return value;
  return 0;
}

export function computeScheduledReview(params: ComputeScheduleParams): ComputedReviewOutcome {
  const { node, reviewDeckId, algorithmVersion, stateJson, beforeLearningStep, rating, now, settings, profile } =
    params;
  const card = parseReviewCardState(algorithmVersion, stateJson);
  const result = params.scheduler.review({ card, grade: rating, now: new Date(now) });
  const rawCard = result.card as ExtendedSchedulerCard;

  let nextStage = toStage(Number(rawCard.state));
  let nextLearningStep = Math.max(0, Math.floor(Number(rawCard.learningStep ?? 0))) || 0;
  let dueAtMs = rawCard.dueAt.getTime();
  const stateBefore = Number(card.state);
  const stepBefore = Number(card.learningStep ?? beforeLearningStep ?? 0);

  if (profile.enableShortTerm) {
    const steps = (stateBefore === 2 || stateBefore === 3 ? profile.relearningSteps : profile.learningSteps) || [];
    const targetStage: 1 | 3 = stateBefore === 2 || stateBefore === 3 ? 3 : 1;
    if (steps.length > 0 && rating !== 4) {
      let nextStep = -1;
      let stepMs = 0;
      if (rating === 1) {
        nextStep = 0;
        stepMs = stepTextToMs(steps[0]);
      } else if (rating === 2 && (stateBefore === 0 || stateBefore === 1 || stateBefore === 3)) {
        nextStep = stateBefore === 0 ? 0 : Math.min(stepBefore, steps.length - 1);
        stepMs = nextStep === 0 ? hardFirstStepMs(steps) : stepTextToMs(steps[nextStep]);
      } else if (rating === 3 && (stateBefore === 0 || stateBefore === 1 || stateBefore === 3)) {
        const nextIdx = stateBefore === 0 ? 1 : stepBefore + 1;
        if (nextIdx < steps.length) {
          nextStep = nextIdx;
          stepMs = stepTextToMs(steps[nextIdx]);
        }
      }
      if (stepMs > 0 && nextStep >= 0) {
        if (nextStage === 2) {
          nextStage = targetStage;
          nextLearningStep = nextStep;
        }
        dueAtMs = now + stepMs;
      }
    }
  }

  let dayLearning: 0 | 1 = 0;
  if (nextStage === 1 || nextStage === 3) {
    const nextDayAt = nextDayStartMs(now, settings.dayStartHour);
    const baseMs = Math.max(0, dueAtMs - now);
    const msUntilRollover = Math.max(0, nextDayAt - now);
    if (baseMs >= msUntilRollover) {
      dayLearning = 1;
      const days = Math.floor((baseMs - msUntilRollover) / DAY_MS) + 1;
      dueAtMs = offsetStudyDayStart(now, settings.dayStartHour, days);
    } else if (settings.learningStepFuzz !== false && baseMs > 0) {
      const seed = String(node.id) + String(rawCard.reps ?? 0);
      let hash = 2166136261;
      for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619) >>> 0;
      }
      const fuzzMs = Math.floor((hash / 4294967296) * Math.min(baseMs * 0.25, 300000));
      dueAtMs = Math.min(nextDayAt - 1000, now + baseMs + fuzzMs);
    }
  }

  if (nextStage === 2) {
    const scheduled = Number(rawCard.scheduledDays);
    const raw =
      Number.isFinite(scheduled) && scheduled > 0 ? scheduled : Math.max(1, Math.round((dueAtMs - now) / DAY_MS));
    const maximum = Math.max(1, Math.round(Number(profile.maximumInterval) || 36500));
    let baseMin = 1;
    if (stateBefore === 2) {
      const previous = Math.max(
        1,
        Math.round(scheduledIntervalDays(card, card.dueAt.getTime(), settings.dayStartHour)),
      );
      baseMin = Math.max(1, minimumReviewFuzzInterval(raw, previous, maximum));
    }
    const minimum = Math.max(1, Math.min(maximum, Math.max(baseMin, params.forcedMinDays ?? 1)));
    const days = params.reviewIntervalDays(node, reviewDeckId, raw, minimum, maximum, now, Number(rawCard.reps ?? 0));
    dueAtMs = offsetStudyDayStart(now, settings.dayStartHour, days);
  }

  const finalIntervalDays =
    nextStage === 2 || dayLearning === 1
      ? studyDayInterval(now, dueAtMs, settings.dayStartHour)
      : (dueAtMs - now) / DAY_MS;

  const serializedCard = {
    ...rawCard,
    state: nextStage,
    learningStep: nextLearningStep,
    dueAt: new Date(dueAtMs),
    finalIntervalDays,
    dayLearning,
  };

  return {
    scheduled: {
      nextStage,
      learningStep: nextLearningStep,
      dayLearning,
      dueAtMs,
      finalIntervalDays,
      serializedState: JSON.stringify(serializedCard),
      reps: Number(rawCard.reps ?? 0),
      lapses: Number(rawCard.lapses ?? 0),
      stability: Number(rawCard.stability ?? 0),
      difficulty: Number(rawCard.difficulty ?? 0),
    },
    revlog: result.revlog,
  };
}

export function previewCardGrades(
  base: Omit<ComputeScheduleParams, 'rating' | 'forcedMinDays'>,
): readonly [ComputedReviewOutcome, ComputedReviewOutcome, ComputedReviewOutcome, ComputedReviewOutcome] {
  const stateBefore = Number(parseReviewCardState(base.algorithmVersion, base.stateJson).state);
  const again = computeScheduledReview({ ...base, rating: 1 });
  const hard = computeScheduledReview({ ...base, rating: 2 });
  if (stateBefore === 2) {
    const goodMin = hard.scheduled.nextStage === 2 ? hard.scheduled.finalIntervalDays + 1 : 1;
    const good = computeScheduledReview({ ...base, rating: 3, forcedMinDays: goodMin });
    const easyMin = good.scheduled.nextStage === 2 ? good.scheduled.finalIntervalDays + 1 : 1;
    const easy = computeScheduledReview({ ...base, rating: 4, forcedMinDays: easyMin });
    return [again, hard, good, easy] as const;
  }
  const good = computeScheduledReview({ ...base, rating: 3 });
  const easyMin =
    good.scheduled.nextStage === 2 || good.scheduled.dayLearning === 1 ? good.scheduled.finalIntervalDays + 1 : 1;
  const easy = computeScheduledReview({ ...base, rating: 4, forcedMinDays: easyMin });
  return [again, hard, good, easy] as const;
}

export function calculateSingleGrade(base: Omit<ComputeScheduleParams, 'forcedMinDays'>): ComputedReviewOutcome {
  const stateBefore = Number(parseReviewCardState(base.algorithmVersion, base.stateJson).state);
  if (stateBefore === 2 && (base.rating === 3 || base.rating === 4)) {
    const hard = computeScheduledReview({ ...base, rating: 2 });
    const goodMin = hard.scheduled.nextStage === 2 ? hard.scheduled.finalIntervalDays + 1 : 1;
    if (base.rating === 3) return computeScheduledReview({ ...base, forcedMinDays: goodMin });
    const good = computeScheduledReview({ ...base, rating: 3, forcedMinDays: goodMin });
    const easyMin = good.scheduled.nextStage === 2 ? good.scheduled.finalIntervalDays + 1 : 1;
    return computeScheduledReview({ ...base, forcedMinDays: easyMin });
  }
  if (stateBefore !== 2 && base.rating === 4) {
    const good = computeScheduledReview({ ...base, rating: 3 });
    const easyMin =
      good.scheduled.nextStage === 2 || good.scheduled.dayLearning === 1 ? good.scheduled.finalIntervalDays + 1 : 1;
    return computeScheduledReview({ ...base, forcedMinDays: easyMin });
  }
  return computeScheduledReview(base);
}

export function defaultReviewIntervalDays(
  nodeId: string,
  raw: number,
  minimum: number,
  maximum: number,
  reps: number,
  enableFuzz: boolean,
): number {
  const ideal = Math.min(maximum, Math.max(minimum, Math.round(raw)));
  const [lower, upper] = constrainedFuzzBounds(raw, minimum, maximum);
  if (!enableFuzz) return ideal;
  const factor = stableRandom(String(nodeId) + '|' + String(reps));
  return lower + Math.floor(factor * (1 + upper - lower));
}
