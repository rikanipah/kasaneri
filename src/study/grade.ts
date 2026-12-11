/** 共享评分预览与最终排程计算，提交状态及评分日志。 */
import { DefaultScheduler, Rating } from 'ts-fsrs';
import type { Material } from '../core/model';
import type { Repository } from '../data/database';
import type { DeckProfiles } from '../folders/decks';
import { profileKey } from '../folders/decks';
import type { StudySettings } from '../core/settings';
import { readSchedule } from '../sync/study-changes';
import { minimumReviewFuzzInterval } from './fuzz';
import { nextDayStartMs, offsetStudyDayStart, studyDayInterval } from '../core/study-day';
import { scheduledIntervalDays } from './quota';
import { appendSyncOp } from '../sync/op-stream';

type Row = Record<string, unknown>;
type Scheduler = Awaited<ReturnType<typeof DefaultScheduler>>;

export interface GradeContext {
  repository: Repository;
  settings: StudySettings;
  profiles: DeckProfiles;
  card(row: Row): any;
  schedulerForDeck(folderId: string | null): Scheduler;

  reviewIntervalDays(
    node: Material,
    reviewDeckId: string,
    raw: number,
    minimum: number,
    maximum: number,
    now: number,
    reps: number,
  ): number;

  loadBalanceAdjust(presetKey: string, stage: unknown, enabled: unknown, dueAt: unknown, delta: number): void;
}

export interface FsrsGradeInput {
  node: Material;
  before: Row;
  rating: 1 | 2 | 3 | 4;
  now: number;
  eventId: string;
  details: Record<string, unknown>;
}

const DAY_MS = 86400000;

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

function computeFsrsSingle(
  context: GradeContext,
  input: Pick<FsrsGradeInput, 'node' | 'before' | 'rating' | 'now'>,
  forcedMinDays?: number,
) {
  const { node, before, rating, now } = input;
  const { settings, profiles } = context;
  const reviewDeckId = String(before.review_deck_id);
  const profile = profiles.resolve(reviewDeckId);
  const card = context.card(before);
  const result = context.schedulerForDeck(reviewDeckId).review({ card, grade: rating, now: new Date(now) });
  let dueAt = result.card.dueAt.getTime();
  const stateBefore = Number(card.state),
    stepBefore = Number((card as any).learningStep ?? before.learning_step ?? 0);

  if (profile.enableShortTerm) {
    const steps = (stateBefore === 2 || stateBefore === 3 ? profile.relearningSteps : profile.learningSteps) || [];
    const targetStage = stateBefore === 2 || stateBefore === 3 ? 3 : 1;
    if (steps.length > 0 && rating !== 4) {
      let nextStep = -1,
        stepMs = 0;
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
        if (result.card.state === 2) {
          (result.card as any).state = targetStage;
          (result.card as any).learningStep = nextStep;
        }
        dueAt = now + stepMs;
      }
    }
  }

  let dayLearning = 0;
  if (result.card.state === 1 || result.card.state === 3) {
    const nextDayAt = nextDayStartMs(now, settings.dayStartHour);
    const baseMs = Math.max(0, dueAt - now);
    const msUntilRollover = Math.max(0, nextDayAt - now);
    if (baseMs >= msUntilRollover) {
      dayLearning = 1;
      const days = Math.floor((baseMs - msUntilRollover) / DAY_MS) + 1;
      dueAt = offsetStudyDayStart(now, settings.dayStartHour, days);
    } else if (settings.learningStepFuzz !== false && baseMs > 0) {
      const seed = String(node.id) + String((result.card as any).reps ?? 0);
      let hash = 2166136261;
      for (let i = 0; i < seed.length; i++) {
        hash ^= seed.charCodeAt(i);
        hash = Math.imul(hash, 16777619) >>> 0;
      }
      const fuzzMs = Math.floor((hash / 4294967296) * Math.min(baseMs * 0.25, 300000));
      dueAt = Math.min(nextDayAt - 1000, now + baseMs + fuzzMs);
    }
  }

  if (result.card.state === 2) {
    const scheduled = Number((result.card as any).scheduledDays);
    const raw =
      Number.isFinite(scheduled) && scheduled > 0 ? scheduled : Math.max(1, Math.round((dueAt - now) / DAY_MS));
    const maximum = Math.max(1, Math.round(Number(profile.maximumInterval) || 36500));
    let baseMin = 1;
    if (stateBefore === 2) {
      const previous = Math.max(
        1,
        Math.round(scheduledIntervalDays(card, card.dueAt.getTime(), settings.dayStartHour)),
      );
      baseMin = Math.max(1, minimumReviewFuzzInterval(raw, previous, maximum));
    }
    const minimum = Math.max(1, Math.min(maximum, Math.max(baseMin, forcedMinDays ?? 1)));
    const days = context.reviewIntervalDays(
      node,
      reviewDeckId,
      raw,
      minimum,
      maximum,
      now,
      Number((result.card as any).reps ?? 0),
    );
    dueAt = offsetStudyDayStart(now, settings.dayStartHour, days);
  }

  if (result.card.dueAt.getTime() !== dueAt) (result.card as any).dueAt = new Date(dueAt);
  const finalIntervalDays =
    result.card.state === 2 || dayLearning === 1
      ? studyDayInterval(now, dueAt, settings.dayStartHour)
      : (dueAt - now) / DAY_MS;
  (result.card as any).finalIntervalDays = finalIntervalDays;
  (result.card as any).dayLearning = dayLearning;
  const learningStep = Math.max(0, Math.floor(Number((result.card as any).learningStep ?? 0))) || 0;
  return { result, dueAt, dayLearning, learningStep, finalIntervalDays };
}

export function previewFsrsGrades(context: GradeContext, input: Pick<FsrsGradeInput, 'node' | 'before' | 'now'>) {
  const stateBefore = Number(context.card(input.before).state);
  const again = computeFsrsSingle(context, { ...input, rating: 1 });
  const hard = computeFsrsSingle(context, { ...input, rating: 2 });
  if (stateBefore === 2) {
    const goodMin = hard.result.card.state === 2 ? hard.finalIntervalDays + 1 : 1;
    const good = computeFsrsSingle(context, { ...input, rating: 3 }, goodMin);
    const easyMin = good.result.card.state === 2 ? good.finalIntervalDays + 1 : 1;
    const easy = computeFsrsSingle(context, { ...input, rating: 4 }, easyMin);
    return [again, hard, good, easy] as const;
  }
  const good = computeFsrsSingle(context, { ...input, rating: 3 });
  const easyMin = good.result.card.state === 2 || good.dayLearning === 1 ? good.finalIntervalDays + 1 : 1;
  const easy = computeFsrsSingle(context, { ...input, rating: 4 }, easyMin);
  return [again, hard, good, easy] as const;
}

export function calculateFsrsGrade(
  context: GradeContext,
  input: Pick<FsrsGradeInput, 'node' | 'before' | 'rating' | 'now'>,
) {
  const card = context.card(input.before);
  const stateBefore = Number(card.state);
  if (stateBefore === 2 && (input.rating === 3 || input.rating === 4)) {
    const hard = computeFsrsSingle(context, { ...input, rating: 2 });
    const goodMin = hard.result.card.state === 2 ? hard.finalIntervalDays + 1 : 1;
    if (input.rating === 3) return computeFsrsSingle(context, input, goodMin);
    const good = computeFsrsSingle(context, { ...input, rating: 3 }, goodMin);
    const easyMin = good.result.card.state === 2 ? good.finalIntervalDays + 1 : 1;
    return computeFsrsSingle(context, input, easyMin);
  }
  if (stateBefore !== 2 && input.rating === 4) {
    const good = computeFsrsSingle(context, { ...input, rating: 3 });
    const easyMin = good.result.card.state === 2 || good.dayLearning === 1 ? good.finalIntervalDays + 1 : 1;
    return computeFsrsSingle(context, input, easyMin);
  }
  return computeFsrsSingle(context, input);
}

export function applyFsrsGrade(context: GradeContext, input: FsrsGradeInput): void {
  const { node, before, rating, now, eventId, details } = input;
  const { repository, profiles } = context;
  const reviewDeckId = String(before.review_deck_id);
  const profile = profiles.resolve(reviewDeckId);
  const lapsesBefore = context.card(before).lapses;
  const { result, dueAt, dayLearning, learningStep } = calculateFsrsGrade(context, input);
  const version = 'ts-fsrs/6.0.0:' + (profile.fsrsVersion || 'FSRS-6'),
    state = JSON.stringify(result.card);
  context.loadBalanceAdjust(profileKey(profile), before.stage, before.enabled, before.due_at, -1);
  repository
    .query(
      'UPDATE review_cards SET state=?,due_at=?,stage=?,day_learning=?,learning_step=?,revision=revision+1,algorithm_version=?,updated_at=? WHERE node_id=?',
    )
    .run(state, dueAt, result.card.state, dayLearning, learningStep, version, now, node.id);
  const lapses = result.card.lapses,
    threshold = profile.leechThreshold;
  let leechEffect,
    reviewEnabled = 1;
  if (
    rating === Rating.Again &&
    lapses > lapsesBefore &&
    threshold > 0 &&
    lapses >= threshold &&
    (lapses - threshold) % Math.ceil(threshold / 2) === 0
  ) {
    const previous = readSchedule(repository, node.id)!;
    repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'leech')").run(node.id);
    if (profile.leechAction === 'suspend') {
      reviewEnabled = 0;
      repository.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(node.id);
      repository
        .query(
          'UPDATE reading_state SET enabled=1,due_at=?,interval_ms=0,reps=0,last_read_at=NULL,revision=revision+1 WHERE node_id=?',
        )
        .run(now, node.id);
    }
    const after = readSchedule(repository, node.id)!;
    leechEffect = {
      previous: {
        tag: previous.leech,
        reviewEnabled: previous.review!.enabled,
        pushEnabled: previous.reading.enabled,
        pushDueAt: previous.reading.due_at,
        pushIntervalMs: previous.reading.interval_ms,
        pushReps: previous.reading.reps,
        pushLastReadAt: previous.reading.last_read_at,
      },
      after: {
        tag: after.leech,
        reviewEnabled: after.review!.enabled,
        pushEnabled: after.reading.enabled,
        pushDueAt: after.reading.due_at,
        pushIntervalMs: after.reading.interval_ms,
        pushReps: after.reading.reps,
        pushLastReadAt: after.reading.last_read_at,
      },
    };
  }
  context.loadBalanceAdjust(profileKey(profile), result.card.state, reviewEnabled, dueAt, 1);
  repository
    .query(
      'INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(
      eventId,
      node.id,
      now,
      rating,
      version,
      String(before.state),
      state,
      JSON.stringify({ revlog: result.revlog, settings: profile, deckId: reviewDeckId, ...details, leechEffect }),
    );
  appendSyncOp(repository, 'review', eventId);
}
