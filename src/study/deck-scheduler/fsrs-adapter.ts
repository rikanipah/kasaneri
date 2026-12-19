/** 纯净 FSRS 排程适配器：解析卡态并生成不可变 ScheduledReviewCard 值对象，不原地篡改第三方返回值。 */
import type { DefaultScheduler, DefaultSchedulerCard } from 'ts-fsrs';
import { fsrs6Float32NextInterval, fsrs6QuantizeDifficulty, fsrs6QuantizeStability } from '../../core/fsrs6-f32';
import { knownReviewAlgorithm } from '../../core/memory-gap';
import { t } from '../../core/i18n';
import type { Material, ScheduledReviewCard } from '../../core/model';
import type { ReviewSettings, StudySettings } from '../../core/settings';
import { nextDayStartMs, offsetStudyDayStart, scheduledIntervalDays, studyDayInterval } from '../../core/study-day';
import { algorithmStateFields, resolveThreeLayerInterval } from '../../core/study-interval';
import { constrainedFuzzBounds, fuzzBounds, minimumReviewFuzzInterval, stableRandom } from './fuzz';

export type FsrsScheduler = Awaited<ReturnType<typeof DefaultScheduler>>;

// 引擎的 scheduledDays 可能已按档位抬高或被最大间隔截断，仅为独立抽日还原模型值。
function modelDrawDays(stability: number, scheduler: FsrsScheduler, profile: ReviewSettings): number | undefined {
  if (profile.fsrsVersion !== 'FSRS-6') return;
  const w20 = scheduler.model.config?.weights?.[20];
  const retention = profile.desiredRetention;
  if (!(typeof w20 === 'number' && w20 > 0 && retention > 0 && retention < 1)) return;
  const raw = fsrs6Float32NextInterval(stability, retention, w20);
  return Number.isFinite(raw) && raw > 0 ? raw : undefined;
}

/** 主动改期保留原有边界。引擎取整日与模型不一致或窗口触及边界时沿用原值。 */
export function reviewDrawInterval(
  days: number,
  stability: number,
  scheduler: FsrsScheduler,
  profile: ReviewSettings,
  minimum: number,
  maximum: number,
): number {
  const raw = modelDrawDays(stability, scheduler, profile);
  if (raw === undefined || raw < 2.5 || Math.round(raw) !== days) return days;
  for (const interval of [raw, days]) {
    const [low, high] = fuzzBounds(interval);
    if (low <= minimum || high >= maximum) return days;
  }
  return raw;
}

const DAY_MS = 86400000;

interface ParsedCardJson {
  cardId?: string | number;
  state: number;
  scheduleStatus?: 'learning' | 'new' | 'review';
  stability?: number;
  stabilityFast?: number;
  difficulty?: number;
  reps?: number;
  lapses?: number;
  scheduledDays?: number;
  dueAt: string | number | Date;
  lastReviewAt?: string | number | Date | null;
  learningStep?: number;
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
  if (!knownReviewAlgorithm(algorithmVersion)) {
    throw Error(t('这张卡片的复习数据来自其他算法版本，需要迁移后使用。'));
  }
  const state = JSON.parse(stateJson) as ParsedCardJson;
  const dueAt = new Date(state.dueAt);
  const lastReviewAt = state.lastReviewAt ? new Date(state.lastReviewAt) : null;
  if (!Number.isFinite(dueAt.getTime()) || (lastReviewAt && !Number.isFinite(lastReviewAt.getTime()))) {
    throw Error(t('复习日期无效。'));
  }
  return {
    cardId: state.cardId ?? 0,
    state: state.state as ExtendedSchedulerCard['state'],
    scheduleStatus: state.scheduleStatus ?? 'new',
    stability: state.stability ?? 0,
    stabilityFast: state.stabilityFast ?? state.stability ?? 0,
    difficulty: state.difficulty ?? 0,
    reps: state.reps ?? 0,
    lapses: state.lapses ?? 0,
    scheduledDays: state.scheduledDays ?? 0,
    dueAt,
    lastReviewAt,
    learningStep: state.learningStep ?? 0,
  };
}

export interface ComputeScheduleParams<T extends Pick<Material, 'id'> = Material> {
  repeatState?: string;
  node: T;
  reviewDeckId: string;
  algorithmVersion: string;
  stateJson: string;
  beforeLearningStep: number;
  rating: 1 | 2 | 3 | 4;
  now: number;
  settings: Readonly<Pick<StudySettings, 'dayStartHour' | 'learningStepFuzz' | 'reviewFuzz' | 'loadBalance'>>;
  profile: ReviewSettings;
  scheduler: FsrsScheduler;
  reviewIntervalDays: (
    node: T,
    reviewDeckId: string,
    algorithmIntervalDays: number,
    minimumDays: number,
    maximumDays: number,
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

interface InternalReviewOutcome {
  outcome: ComputedReviewOutcome;
  rawStability: number;
  rawDifficulty: number;
}

function computeReview<T extends Pick<Material, 'id'>>(params: ComputeScheduleParams<T>): InternalReviewOutcome {
  const { node, reviewDeckId, algorithmVersion, stateJson, beforeLearningStep, rating, now, settings, profile } =
    params;
  const card = parseReviewCardState(algorithmVersion, stateJson);
  // 已结算的部分短期只重跑学习步骤。保留长期记忆，不生成第二份 FSRS 训练记录。
  const result = params.repeatState ? null : params.scheduler.review({ card, grade: rating, now: new Date(now) });
  const rawCard = (result?.card ?? card) as ExtendedSchedulerCard;

  let nextStage = toStage(Number(rawCard.state));
  let nextLearningStep = Math.max(0, Math.floor(Number(rawCard.learningStep ?? 0))) || 0;
  let dueAtMs = rawCard.dueAt.getTime();
  const stateBefore = Number(card.state);
  const stepBefore = Number(card.learningStep ?? beforeLearningStep ?? 0);
  let repeatFinished = !!params.repeatState;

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
        repeatFinished = false;
        if (nextStage === 2 || params.repeatState) {
          nextStage = targetStage;
          nextLearningStep = nextStep;
        }
        dueAtMs = now + stepMs;
      }
    }
  }

  if (repeatFinished && params.repeatState) {
    const saved = parseReviewCardState(algorithmVersion, params.repeatState);
    const state = JSON.parse(params.repeatState) as { finalIntervalDays?: number; dayLearning?: number };
    return {
      rawStability: saved.stability,
      rawDifficulty: saved.difficulty,
      outcome: {
        revlog: null,
        scheduled: {
          serializedState: params.repeatState,
          nextStage: toStage(saved.state),
          dueAtMs: saved.dueAt.getTime(),
          dayLearning: state.dayLearning === 1 ? 1 : 0,
          finalIntervalDays: state.finalIntervalDays ?? saved.scheduledDays,
          learningStep: saved.learningStep,
          reps: saved.reps,
          lapses: saved.lapses,
          stability: saved.stability,
          difficulty: saved.difficulty,
        },
      },
    };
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

  let algorithm: ReturnType<typeof algorithmStateFields> | undefined;
  if (nextStage === 2) {
    const scheduled = Number(rawCard.scheduledDays);
    // 算法间隔取 FSRS 直接给出的理想间隔（可保留小数）；取整后的算法整数日仅用于算法到期日与排序。
    const algorithmIntervalDays =
      Number.isFinite(scheduled) && scheduled > 0 ? scheduled : Math.max(1, Math.round((dueAtMs - now) / DAY_MS));
    const maximumDays = Math.max(1, Math.round(Number(profile.maximumInterval) || 36500));
    let drawIntervalDays = algorithmIntervalDays;
    // 先用实际抽日窗口判断前次间隔能否作为下限，再合并前一档的实际日约束。
    if (stateBefore === 2 && rating >= 2 && settings.reviewFuzz && !settings.loadBalance) {
      drawIntervalDays = modelDrawDays(rawCard.stability, params.scheduler, profile) ?? algorithmIntervalDays;
    }
    let baseMin = 1;
    if (stateBefore === 2) {
      const previous = Math.max(
        1,
        Math.round(scheduledIntervalDays(card, card.dueAt.getTime(), settings.dayStartHour)),
      );
      baseMin = Math.max(1, minimumReviewFuzzInterval(drawIntervalDays, previous, maximumDays));
    }
    const minimumDays = Math.max(1, Math.min(maximumDays, Math.max(baseMin, params.forcedMinDays ?? 1)));
    // 初学或重学 Good 已毕业时，引擎可能先把 Easy 提至 Good + 1。抽日从模型值出发，
    // 再用实际 Good 日约束，避免对同一档重复抬高。算法层仍保留引擎输出。
    const learningGraduating =
      stateBefore <= 1 &&
      profile.learningSteps?.length > 0 &&
      (stateBefore === 0 ? 1 : stepBefore + 1) >= profile.learningSteps.length;
    const relearningGraduating =
      stateBefore === 3 && profile.relearningSteps?.length > 0 && stepBefore + 1 >= profile.relearningSteps.length;
    if (
      rating === 4 &&
      (learningGraduating || relearningGraduating) &&
      profile.fsrsVersion === 'FSRS-6' &&
      profile.enableShortTerm &&
      settings.reviewFuzz !== false &&
      settings.loadBalance !== true &&
      params.forcedMinDays !== undefined
    ) {
      const raw = params.scheduler.model.nextInterval(rawCard, profile.desiredRetention);
      if (raw > 0 && raw < algorithmIntervalDays) drawIntervalDays = raw;
    }
    const actualIntervalDays = params.reviewIntervalDays(
      node,
      reviewDeckId,
      drawIntervalDays,
      minimumDays,
      maximumDays,
      now,
      Number(rawCard.reps ?? 0),
    );
    const layers = resolveThreeLayerInterval({
      baseNow: now,
      dayStartHour: settings.dayStartHour,
      algorithmIntervalDays,
      actualDays: actualIntervalDays,
      minimumDays: 1,
      maximumDays,
    });
    algorithm = algorithmStateFields(layers.algorithm);
    dueAtMs = layers.actual.actualDueAt;
  }

  // 状态 JSON 继续以既有字段承载三层口径：scheduledDays=算法间隔，finalIntervalDays=实际间隔，dueAt=实际到期日。
  const finalIntervalDays =
    nextStage === 2 || dayLearning === 1
      ? studyDayInterval(now, dueAtMs, settings.dayStartHour)
      : (dueAtMs - now) / DAY_MS;

  const rawStability = Number(rawCard.stability ?? 0);
  const rawDifficulty = Number(rawCard.difficulty ?? 0);
  const quantizeFsrs6 = profile.fsrsVersion === 'FSRS-6' && !params.repeatState && Number(rawCard.reps ?? 0) > 0;
  const stability = quantizeFsrs6 && rawStability > 0 ? fsrs6QuantizeStability(rawStability) : rawStability;
  const difficulty = quantizeFsrs6 && rawDifficulty > 0 ? fsrs6QuantizeDifficulty(rawDifficulty) : rawDifficulty;
  const quantizedMemory = quantizeFsrs6
    ? {
        ...(rawStability > 0 ? { stability } : {}),
        ...(rawDifficulty > 0 ? { difficulty } : {}),
      }
    : undefined;

  const serializedCard = {
    ...rawCard,
    ...quantizedMemory,
    ...(params.repeatState ? { scheduleStatus: 'learning' } : {}),
    state: nextStage,
    learningStep: nextLearningStep,
    dueAt: new Date(dueAtMs),
    finalIntervalDays,
    dayLearning,
    ...algorithm,
  };

  return {
    rawStability,
    rawDifficulty,
    outcome: {
      scheduled: {
        nextStage,
        learningStep: nextLearningStep,
        dayLearning,
        dueAtMs,
        finalIntervalDays,
        serializedState: JSON.stringify(serializedCard),
        reps: Number(rawCard.reps ?? 0),
        lapses: Number(rawCard.lapses ?? 0),
        stability,
        difficulty,
      },
      revlog: result?.revlog ?? null,
    },
  };
}

export function computeScheduledReview<T extends Pick<Material, 'id'>>(
  params: ComputeScheduleParams<T>,
): ComputedReviewOutcome {
  return computeReview(params).outcome;
}

// 初学 Good 仍有分钟步时也需估计毕业日。重学毕业则按未取整的 Good 模型间隔估计 Easy 下限。
function graduationEasy<T extends Pick<Material, 'id'>>(
  base: Omit<ComputeScheduleParams<T>, 'rating' | 'forcedMinDays'>,
  stateBefore: number,
  good: InternalReviewOutcome,
): ComputedReviewOutcome {
  const goodCard = good.outcome.scheduled;
  const schedule = (forcedMinDays: number) => computeScheduledReview({ ...base, rating: 4, forcedMinDays });
  const floor = goodCard.nextStage === 2 || goodCard.dayLearning === 1 ? goodCard.finalIntervalDays + 1 : 1;
  if (base.repeatState || base.profile.fsrsVersion !== 'FSRS-6') return schedule(floor);
  let raw: number | undefined;
  if (stateBefore <= 1 && goodCard.nextStage !== 2) {
    const memory = parseReviewCardState(base.algorithmVersion, goodCard.serializedState);
    raw = base.scheduler.model.nextInterval(
      { ...memory, stability: good.rawStability, difficulty: good.rawDifficulty },
      base.profile.desiredRetention,
    );
  } else if (
    stateBefore === 3 &&
    goodCard.nextStage === 2 &&
    base.settings.reviewFuzz &&
    !base.settings.loadBalance &&
    floor <= base.profile.maximumInterval
  ) {
    raw = modelDrawDays(good.rawStability, base.scheduler, base.profile);
  }
  if (raw === undefined || !Number.isFinite(raw) || raw <= 0) return schedule(floor);
  const days = base.reviewIntervalDays(
    base.node,
    base.reviewDeckId,
    raw,
    1,
    base.profile.maximumInterval,
    base.now,
    goodCard.reps,
  );
  if (stateBefore !== 3 || days + 1 >= floor) return schedule(Math.max(floor, days + 1));
  // 自定义权重可能让 Easy 与可见 Good 同日，此时仍按可见 Good 的次日下限抽取。
  const easy = schedule(days + 1);
  return easy.scheduled.finalIntervalDays < floor ? schedule(floor) : easy;
}

export function previewCardGrades(
  base: Omit<ComputeScheduleParams, 'rating' | 'forcedMinDays'>,
  repeatAgain?: string,
): readonly [ComputedReviewOutcome, ComputedReviewOutcome, ComputedReviewOutcome, ComputedReviewOutcome] {
  const stateBefore = Number(parseReviewCardState(base.algorithmVersion, base.stateJson).state);
  const again = computeScheduledReview({ ...base, rating: 1, repeatState: base.repeatState ?? repeatAgain });
  const hard = computeScheduledReview({ ...base, rating: 2 });
  if (stateBefore === 2) {
    const goodMin = hard.scheduled.nextStage === 2 ? hard.scheduled.finalIntervalDays + 1 : 1;
    const good = computeScheduledReview({ ...base, rating: 3, forcedMinDays: goodMin });
    const easyMin = good.scheduled.nextStage === 2 ? good.scheduled.finalIntervalDays + 1 : 1;
    const easy = computeScheduledReview({ ...base, rating: 4, forcedMinDays: easyMin });
    return [again, hard, good, easy] as const;
  }
  const good = computeReview({ ...base, rating: 3 });
  const easy = graduationEasy(base, stateBefore, good);
  return [again, hard, good.outcome, easy] as const;
}

export function calculateSingleGrade<T extends Pick<Material, 'id'>>(
  base: Omit<ComputeScheduleParams<T>, 'forcedMinDays'>,
): ComputedReviewOutcome {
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
    const good = computeReview({ ...base, rating: 3 });
    return graduationEasy(base, stateBefore, good);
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
