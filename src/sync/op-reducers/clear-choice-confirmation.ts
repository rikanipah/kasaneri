/** 清除裁决确认：绑定已展示的评价事实、观察依据、有效状态与明确选择，复核通过后才返回重算计划。 */
import { createHash } from 'node:crypto';
import {
  isFinalClearChoice,
  isNonEmptyText,
  isValidRatingValue,
  isValidUniqueIds,
  planClearChoiceBatch,
  type ClearChoiceRequest,
  type ClearChoiceState,
} from './clear-choice-batch';
import type { RatingFact } from './clear-causality';

const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0;

function validRating(row: RatingFact): boolean {
  return (
    isNonEmptyText(row?.cardId) &&
    isNonEmptyText(row.ratingEventId) &&
    isNonEmptyText(row.source) &&
    isValidRatingValue(row.rating) &&
    (row.order === undefined || positive(row.order))
  );
}

function ratingTuple(row: RatingFact) {
  return [row.cardId, row.ratingEventId, row.source, row.rating, row.order ?? null];
}

/** 不使用集合遍历顺序作为业务顺序。显式重算顺序属于评分事实，必须参与摘要。 */
function sortedRows<T>(rows: readonly T[], tuple: (item: T) => readonly unknown[]) {
  return rows.map(item => JSON.stringify(tuple(item))).sort();
}

function fingerprint(state: ClearChoiceState, request: ClearChoiceRequest, revision: number): string | null {
  if (
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    !state?.evidence?.clear ||
    !(state.settled instanceof Map) ||
    typeof state.disputed !== 'boolean' ||
    !Array.isArray(state.effective) ||
    !Array.isArray(state.evidence.ratings) ||
    !Array.isArray(state.evidence.observations) ||
    !Array.isArray(request?.ids)
  )
    return null;
  const { clear, ratings, observations } = state.evidence;
  const { cardId, clearEventId, choice, ids } = request;
  if (
    !isNonEmptyText(clear.cardId) ||
    !isNonEmptyText(clear.clearEventId) ||
    !isNonEmptyText(clear.source) ||
    !isNonEmptyText(cardId) ||
    !isNonEmptyText(clearEventId) ||
    !isValidUniqueIds(ids) ||
    !isFinalClearChoice(choice)
  )
    return null;
  if (
    Array.from(ratings).some(row => !validRating(row)) ||
    Array.from(state.effective).some(row => !validRating(row)) ||
    Array.from(observations).some(
      row =>
        !isNonEmptyText(row?.cardId) ||
        !isNonEmptyText(row.clearEventId) ||
        !isNonEmptyText(row.ratingEventId) ||
        typeof row.clearSawRating !== 'boolean' ||
        typeof row.ratingSawClear !== 'boolean',
    )
  )
    return null;
  const settled = [...state.settled];
  if (settled.some(([id, value]) => !isNonEmptyText(id) || !isFinalClearChoice(value))) return null;

  const data = [
    revision,
    [cardId, clearEventId, choice, [...ids].sort()],
    [clear.cardId, clear.clearEventId, clear.source],
    sortedRows(ratings, ratingTuple),
    sortedRows(observations, row => [
      row.cardId,
      row.clearEventId,
      row.ratingEventId,
      row.clearSawRating,
      row.ratingSawClear,
    ]),
    sortedRows(state.effective, ratingTuple),
    sortedRows(settled, ([id, value]) => [id, value]),
    state.disputed,
  ];
  return createHash('sha256').update(JSON.stringify(data)).digest('hex');
}

/** 只为当前可执行的选择准备摘要。版本由调用方提供，每次事实或裁决变动后须单调递增。 */
export function prepareClearChoiceConfirmation(
  state: ClearChoiceState,
  request: ClearChoiceRequest,
  revision: number,
): string | null {
  const token = fingerprint(state, request, revision);
  return token && planClearChoiceBatch(state, request).status === 'ready' ? token : null;
}

/** 调用方须在同一事务内读取当前快照、复核旧摘要并提交。此处不持有锁或持久化状态。 */
export function confirmClearChoiceBatch(
  state: ClearChoiceState,
  request: ClearChoiceRequest,
  revision: number,
  confirmation: string,
): ReturnType<typeof planClearChoiceBatch> {
  if (typeof confirmation !== 'string' || !/^[0-9a-f]{64}$/.test(confirmation))
    return { status: 'invalid', ids: [], replays: [] };
  if (fingerprint(state, request, revision) !== confirmation) return { status: 'stale', ids: [], replays: [] };
  return planClearChoiceBatch(state, request);
}
