/** 回放所有有效评价，只保留当前显示范围内的曲线。 */
import type { CardCurvePoint } from '../../core/model';
import { learnedDates, missingFastTrack, validLearnedMemory, memoryTime } from '../../core/memory-gap';
import { studyDayInterval, studyHistoryCutoff } from '../../core/study-day';
import { cardReplayRows, isSingleAnkiHistory, type ReplayRow } from '../store';
import type { StatsContext } from './stats';

type Evaluation = Pick<CardCurvePoint, 'id' | 'at' | 'rating'>;
type Memory = { stability: number; difficulty: number; stabilityFast: number };
type State = Memory & { state: number; reps: number; lastReviewAt?: unknown; dueAt?: unknown; cardId?: string };

function readState(json: string): State | null {
  try {
    return JSON.parse(json) as State | null;
  } catch {
    return null;
  }
}

function verifiedSnapshot(row: ReplayRow, nodeId: string, version: string): Memory | null {
  const next = readState(row.next);
  if (
    !next ||
    row.algorithm !== 'ts-fsrs/6.0.0:' + version ||
    (next.cardId != null && next.cardId !== nodeId) ||
    !Number.isSafeInteger(next.reps) ||
    next.reps < 1 ||
    learnedDates(next)?.last !== row.at ||
    !validLearnedMemory(next) ||
    missingFastTrack(row.algorithm, version, next.stabilityFast)
  )
    return null;
  return next;
}

export function replayCardHistory(
  context: StatsContext,
  nodeId: string,
  history: Evaluation[],
  deckId: string | null,
): CardCurvePoint[] {
  const points = history.map(
    (item): CardCurvePoint => ({
      ...item,
      source: 'excluded',
      until: item.at,
      probabilities: [],
      stability: null,
      difficulty: null,
    }),
  );
  if (!points.length || !deckId) return points;
  const wanted = new Map(points.map(point => [point.id, point]));
  const { pool } = context;
  const scheduler = pool.schedulerForDeck(deckId);
  const profile = pool.resolveDeck(deckId);
  const hour = pool.getSettings().dayStartHour;
  const cutoff = studyHistoryCutoff(profile.ignoreRevlogsBefore, hour);
  const version = profile.fsrsVersion;
  // FSRS-7 使用连续时间；FSRS-6 的整数天按本地学习日计算。
  const elapsed = (from: number, to: number) =>
    version === 'FSRS-7' ? scheduler.chrono.difference(new Date(from), new Date(to)) : studyDayInterval(from, to, hour);
  let memory: Memory | null = null;
  let lastAt = 0;
  let count = 0;
  let singleImport: boolean | undefined;
  let afterAnkiReview = false;
  let pending: { point: CardCurvePoint; state: Memory } | undefined;

  function finish(at: number) {
    if (!pending) return;
    const { point, state } = pending;
    pending = undefined;
    point.until = Math.max(at, point.at);
    const span = point.until - point.at;
    const steps = Math.max(1, Math.min(16, Math.ceil(span / 86400000)));
    for (let i = 0; i <= steps; i++) {
      const days = elapsed(point.at, point.at + (span * i) / steps);
      const probability = scheduler.model.forgettingCurve(state, days);
      if (!Number.isFinite(probability)) {
        point.source = 'gap';
        point.probabilities = [];
        return;
      }
      point.probabilities.push(Math.min(1, Math.max(0, probability)));
    }
  }

  for (const row of cardReplayRows(context.store.repository, nodeId, cutoff)) {
    if (
      row.anki != null &&
      ([4, 5].includes(Number(row.anki)) || (Number(row.anki) === 3 && row.factor != null && Number(row.factor) === 0))
    )
      continue;
    finish(row.at);
    if (!wanted.size) break;
    const before = readState(row.prior);
    const reset = before?.reps === 0 && before.state === 0 && before.lastReviewAt == null;
    // 同一导入卡在复习后重新初学时重建记忆，连续初学步骤仍属于同一段。
    const newLearning =
      version === 'FSRS-6' &&
      !cutoff &&
      memory !== null &&
      row.eligible === 1 &&
      afterAnkiReview &&
      row.algorithm === 'anki:historical' &&
      row.anki === 0 &&
      (singleImport ??= isSingleAnkiHistory(context.store.repository, nodeId));
    afterAnkiReview = row.algorithm === 'anki:historical' && (row.anki === 1 || row.anki === 2 || row.anki === 3);
    const previous = memoryTime(before?.lastReviewAt);
    // 截止日是有意截断，显示游标不是。真实重置开始一条新的记忆链。
    if (reset || newLearning) {
      memory = null;
      lastAt = 0;
      if (reset) count = 0;
    }
    // 只允许忽略能证实在截止日之前的前驱。以其累计次数为基准，同毫秒丢记录也能识别。
    if (!lastAt && cutoff && previous < cutoff && before && Number.isSafeInteger(before.reps)) {
      count = before.reps;
    }
    const missing =
      (before?.lastReviewAt != null && !Number.isFinite(previous)) ||
      (before?.reps != null &&
        (!Number.isSafeInteger(before.reps) ||
          before.reps < 0 ||
          (before.reps > 0 &&
            (before.reps !== count || (lastAt && Number.isFinite(previous) && previous !== lastAt)))));
    if (missing || !row.eligible) memory = null;
    else if (memory || !lastAt) {
      const memoryState: Memory = memory ?? { stability: 0, difficulty: 0, stabilityFast: 0 };
      const elapsedDays = lastAt ? elapsed(lastAt, row.at) : 0;
      const retrievability = lastAt ? scheduler.model.forgettingCurve(memoryState, elapsedDays) : 1;
      const next = scheduler.model.step({ memoryState, elapsedDays, retrievability, rating: row.rating });
      memory =
        validLearnedMemory({ ...next, state: 2 }) &&
        !missingFastTrack(null, version, 'stabilityFast' in next ? next.stabilityFast : null)
          ? (next as Memory)
          : null;
    }
    count++;
    lastAt = row.at;
    const point = wanted.get(row.id);
    if (!point) continue;
    wanted.delete(row.id);
    // 快照只用于单段展示，不能作为后续当前参数回放的种子，也不能带入截止日前的记忆。
    const state: Memory | null = memory ?? (cutoff ? null : verifiedSnapshot(row, nodeId, version));
    point.source = memory ? 'replay' : state ? 'snapshot' : 'gap';
    if (state) {
      point.stability = state.stability;
      point.difficulty = state.difficulty;
      pending = { point, state };
    }
  }
  finish(context.now());
  return points;
}
