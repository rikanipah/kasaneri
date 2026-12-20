/** 同步排程快照的读取、校验、比较和恢复。 */
import { t } from '../../core/i18n';
import { nextDayStartMs } from '../../core/study-day';
import {
  hasNodeTag,
  readDayLearning,
  readReviewScheduleRow,
  readReadingScheduleRow,
  writeReviewCardSchedule,
  setNodeTag,
  writeReadingSchedule,
  readBurialDeadline,
  writeBurialDeadline,
} from '../store';

type Reading = { enabled: number; due_at: number; interval_ms: number; reps: number; last_read_at: number | null };
type Review = {
  enabled: number;
  due_at: number;
  stage: number;
  state: string;
  algorithm_version: string;
  day_learning?: number;
};

export type Schedule = {
  reading: Reading;
  review: Review | null;
  leech: boolean;
  later?: boolean;
  hold?: boolean;
  buried?: boolean;
  buriedUntil?: number;
};
export function readSchedule(
  db: Parameters<typeof readReadingScheduleRow>[0] &
    Parameters<typeof readReviewScheduleRow>[0] &
    Parameters<typeof hasNodeTag>[0] &
    Parameters<typeof readBurialDeadline>[0],
  id: string,
): Schedule | null {
  const reading = readReadingScheduleRow(db, id);
  if (!reading) return null;
  const review = readReviewScheduleRow(db, id);
  const buried = hasNodeTag(db, id, 'buried');
  const until = buried ? readBurialDeadline(db, id) : 0;
  return {
    reading,
    review: review ?? null,
    leech: hasNodeTag(db, id, 'leech'),
    ...(hasNodeTag(db, id, 'later') ? { later: true } : {}),
    hold: hasNodeTag(db, id, 'hold'),
    buried,
    ...(until ? { buriedUntil: until } : {}),
  };
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}
export function parseSchedule(text: string): Schedule {
  return validateSchedule(JSON.parse(text));
}
export function validateSchedule(input: unknown): Schedule {
  const value = input as Schedule;
  const reading = value?.reading,
    review = value?.review;
  if (
    !reading ||
    ![0, 1].includes(reading.enabled) ||
    ![reading.due_at, reading.interval_ms, reading.reps].every(finite) ||
    !(reading.last_read_at === null || finite(reading.last_read_at)) ||
    typeof value.leech !== 'boolean' ||
    (value.later !== undefined && typeof value.later !== 'boolean') ||
    (value.hold !== undefined && typeof value.hold !== 'boolean') ||
    (value.buried !== undefined && typeof value.buried !== 'boolean') ||
    (value.buriedUntil !== undefined &&
      (!value.buried ||
        !Number.isSafeInteger(value.buriedUntil) ||
        value.buriedUntil <= 0 ||
        value.buriedUntil > 8640000000000000)) ||
    (review !== null &&
      (!review ||
        ![0, 1].includes(review.enabled) ||
        ![0, 1, 2, 3].includes(review.stage) ||
        !finite(review.due_at) ||
        typeof review.state !== 'string' ||
        typeof review.algorithm_version !== 'string' ||
        !JSON.parse(review.state) ||
        (review.day_learning !== undefined && ![0, 1].includes(review.day_learning))))
  )
    throw Error(t('同步中的排程状态无效。'));
  return value;
}

export function syncedDayLearning(
  db: { getSetting(key: 'studySettings'): unknown },
  stage: number,
  state: { dayLearning?: unknown } | null | undefined,
  reviewedAt: number,
  dueAt: number,
  known?: unknown,
): number {
  if (stage !== 1 && stage !== 3) return 0;
  if (state?.dayLearning === 0 || state?.dayLearning === 1) return state.dayLearning;
  if (known === 0 || known === 1) return known;
  const configured = Number((db.getSetting('studySettings') as { dayStartHour?: number } | null)?.dayStartHour ?? 4);
  const hour = Number.isFinite(configured) && configured >= 0 && configured <= 23 ? Math.round(configured) : 4;
  return Number.isFinite(reviewedAt) && dueAt >= nextDayStartMs(reviewedAt, hour) ? 1 : 0;
}

export function writeSchedule(
  db: Parameters<typeof writeReadingSchedule>[0] &
    Parameters<typeof readDayLearning>[0] &
    Parameters<typeof syncedDayLearning>[0] &
    Parameters<typeof writeReviewCardSchedule>[0] &
    Parameters<typeof writeBurial>[0],
  id: string,
  value: Schedule,
): void {
  const r = value.reading;
  writeReadingSchedule(db, id, r.enabled, r.due_at, r.interval_ms, r.reps, r.last_read_at);
  if (value.review) {
    const c = value.review;
    let parsed: {
      learningStep?: unknown;
      dayLearning?: unknown;
      dueAt?: string | number | Date;
      due?: string | number | Date;
      lastReviewAt?: string | number | Date | null;
    } | null = null;
    try {
      parsed = JSON.parse(c.state);
    } catch {
      // 历史脏状态 JSON 降级为 learningStep=0
    }
    const learningStep = Math.max(0, Math.floor(Number(parsed?.learningStep ?? 0))) || 0;
    let known: unknown = c.day_learning;
    if (
      known === undefined &&
      (c.stage === 1 || c.stage === 3) &&
      parsed?.dayLearning !== 0 &&
      parsed?.dayLearning !== 1
    ) {
      known = readDayLearning(db, id, c.stage, c.state)?.day_learning;
    }
    const savedDue = new Date(parsed?.dueAt ?? parsed?.due ?? NaN).getTime();
    const reviewedAt = parsed?.lastReviewAt ? new Date(parsed.lastReviewAt).getTime() : Date.now();
    const dayLearning = syncedDayLearning(
      db,
      c.stage,
      parsed,
      reviewedAt,
      Number.isFinite(savedDue) ? savedDue : c.due_at,
      known,
    );
    writeReviewCardSchedule(
      db,
      id,
      c.enabled,
      c.due_at,
      c.stage,
      dayLearning,
      learningStep,
      c.state,
      c.algorithm_version,
      Date.now(),
    );
  }
  setNodeTag(db, id, 'leech', value.leech);
  setNodeTag(db, id, 'later', !!value.later);
  setNodeTag(db, id, 'hold', value.hold);
  writeBurial(db, id, value);
}

export function writeBurial(
  db: Parameters<typeof writeBurialDeadline>[0] & Parameters<typeof hasNodeTag>[0] & Parameters<typeof setNodeTag>[0],
  id: string,
  value: Schedule,
) {
  if (value.buriedUntil !== undefined) writeBurialDeadline(db, id, value.buriedUntil);
  else if (value.buried === false && hasNodeTag(db, id, 'buried')) writeBurialDeadline(db, id, 0);
  setNodeTag(db, id, 'buried', value.buried);
}

export function sameReviewProgress(a: Review | null, b: Review | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.stage === b.stage &&
    (a.stage === 0 || (a.state === b.state && a.due_at === b.due_at && a.algorithm_version === b.algorithm_version))
  );
}
export function sameReadingProgress(a: Reading, b: Reading): boolean {
  return (
    a.reps === b.reps &&
    a.interval_ms === b.interval_ms &&
    a.last_read_at === b.last_read_at &&
    (a.last_read_at === null || a.due_at === b.due_at)
  );
}
export function sameTag(a: boolean | undefined, b: boolean | undefined): boolean {
  return a === undefined || b === undefined || a === b;
}
export function sameSchedule(a: Schedule, b: Schedule): boolean {
  return (
    a.leech === b.leech &&
    !!a.later === !!b.later &&
    sameTag(a.hold, b.hold) &&
    sameTag(a.buried, b.buried) &&
    a.review?.enabled === b.review?.enabled &&
    a.reading.enabled === b.reading.enabled &&
    sameReviewProgress(a.review, b.review) &&
    sameReadingProgress(a.reading, b.reading)
  );
}

function sameReadingStrict(a: Reading, b: Reading): boolean {
  return (
    a.enabled === b.enabled &&
    a.due_at === b.due_at &&
    a.interval_ms === b.interval_ms &&
    a.reps === b.reps &&
    a.last_read_at === b.last_read_at
  );
}

function sameReviewStrict(a: Review | null, b: Review | null): boolean {
  if (!a || !b) return a === b;
  return (
    a.enabled === b.enabled &&
    a.due_at === b.due_at &&
    a.stage === b.stage &&
    a.state === b.state &&
    a.algorithm_version === b.algorithm_version &&
    (a.day_learning ?? 0) === (b.day_learning ?? 0)
  );
}

/** 逐字段严格比较：补上 sameSchedule 对 stage=0 与 last_read_at 为空的漏判，用于批量回写前的冲突计数。 */
export function sameScheduleStrict(a: Schedule, b: Schedule): boolean {
  return (
    a.leech === b.leech &&
    !!a.later === !!b.later &&
    !!a.hold === !!b.hold &&
    !!a.buried === !!b.buried &&
    a.buriedUntil === b.buriedUntil &&
    sameReadingStrict(a.reading, b.reading) &&
    sameReviewStrict(a.review, b.review)
  );
}
