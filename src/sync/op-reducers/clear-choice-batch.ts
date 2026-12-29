/** 单卡清除裁决预检：检查已决身份、候选证据以及与本次清除后全部有效评分的重算顺序。 */
import {
  decideClearOfflineConflicts,
  type ClearCausalInput,
  type ClearConflictChoice,
  type RatingFact,
} from './clear-causality';

type FinalChoice = Exclude<ClearConflictChoice, 'defer'>;

/** 调用方提供同一次清除下的完整快照，已生效评分包含正常评价和先前保留的离线评价。 */
export type ClearChoiceState = {
  readonly evidence: ClearCausalInput;
  readonly settled: ReadonlyMap<string, FinalChoice>;
  readonly effective: readonly RatingFact[];
  readonly disputed: boolean;
};

export type ClearChoiceRequest = {
  readonly cardId: string;
  readonly clearEventId: string;
  readonly ids: readonly string[];
  readonly choice: ClearConflictChoice;
};

type Outcome =
  | 'invalid'
  | 'stale'
  | 'frozen'
  | 'deferred'
  | 'duplicate'
  | 'dispute'
  | 'incomplete'
  | 'requires-global-order'
  | 'ambiguous-order'
  | 'ready';

type BatchPlan = {
  status: Outcome;
  ids: readonly string[];
  /** 只新增这些事实，禁止将其直接追加到当前排程。 */
  replays: readonly RatingFact[];
  /** 保留成功时从清除后的初始状态完整重算，已生效事实不重复落账。 */
  fullReplay?: readonly RatingFact[];
};

function result(status: Outcome, ids: readonly string[] = []): BatchPlan {
  return { status, ids, replays: [] };
}

export const isNonEmptyText = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0;
export const isFinalClearChoice = (value: unknown): value is FinalChoice =>
  value === 'discard' || value === 'keep-new-facts';
export const isValidRatingValue = (value: unknown): value is 1 | 2 | 3 | 4 =>
  typeof value === 'number' && [1, 2, 3, 4].includes(value);
export function isValidUniqueIds(ids: unknown): ids is readonly string[] {
  return (
    Array.isArray(ids) &&
    ids.length > 0 &&
    !Array.from(ids).some(id => !isNonEmptyText(id)) &&
    new Set(ids).size === ids.length
  );
}

function orderedFacts(rows: readonly RatingFact[]): RatingFact[] {
  return rows
    .map(({ cardId, ratingEventId, source, rating, order }) => ({ cardId, ratingEventId, source, rating, order }))
    .sort((a, b) => Number(a.order) - Number(b.order));
}

/** 在接受反选或写入计划前核实同卡、同清除的已决及有效事实。 */
function verifyActive(state: ClearChoiceState): Outcome | null {
  const { effective, settled, evidence } = state;
  const active = new Map<string, RatingFact>();
  for (const row of effective) {
    if (
      !row ||
      row.cardId !== evidence.clear.cardId ||
      !isNonEmptyText(row.source) ||
      !isNonEmptyText(row.ratingEventId) ||
      !isValidRatingValue(row.rating) ||
      active.has(row.ratingEventId)
    )
      return 'incomplete';
    if (!Number.isSafeInteger(row.order) || Number(row.order) < 1) return 'ambiguous-order';
    active.set(row.ratingEventId, row);
  }
  for (const [id, prior] of settled) {
    if (!isNonEmptyText(id) || !isFinalClearChoice(prior)) return 'invalid';
    if ((prior === 'keep-new-facts') !== active.has(id)) return 'incomplete';
  }
  for (const row of evidence.ratings) {
    if (!row || !isNonEmptyText(row.ratingEventId)) return 'incomplete';
    const known = active.get(row.ratingEventId);
    if (!known) continue;
    if (known.cardId !== row.cardId || known.source !== row.source || known.rating !== row.rating) return 'incomplete';
    if (known.order !== row.order) return 'ambiguous-order';
  }
  return null;
}

/** 预检纯计划。调用方负责校验用户确认的候选版本及清除版本，并在提交前重新核实。 */
export function planClearChoiceBatch(state: ClearChoiceState, request: ClearChoiceRequest): BatchPlan {
  if (!request || !isNonEmptyText(request.cardId) || !isNonEmptyText(request.clearEventId)) return result('invalid');
  const { cardId, clearEventId, ids, choice } = request;
  if (choice !== 'defer' && !isFinalClearChoice(choice)) return result('invalid');
  if (!isValidUniqueIds(ids)) return result('invalid');
  if (
    !state?.evidence?.clear ||
    !Array.isArray(state.effective) ||
    !Array.isArray(state.evidence.ratings) ||
    !Array.isArray(state.evidence.observations) ||
    !isNonEmptyText(state.evidence.clear.source)
  )
    return result('incomplete');
  const { evidence, settled, effective } = state;
  if (evidence.clear.cardId !== cardId || evidence.clear.clearEventId !== clearEventId) return result('stale');
  if (state.disputed) return result('frozen');
  if (choice === 'defer') return result('deferred');
  const error = verifyActive(state);
  if (error) return result(error);
  const fresh = ids.filter(id => !settled.has(id));
  const wanted = new Set(fresh);
  if (effective.some(row => wanted.has(row.ratingEventId))) return result('incomplete');
  const ratings = evidence.ratings.filter(r => wanted.has(r.ratingEventId));
  const observations = evidence.observations.filter(o => o && wanted.has(o.ratingEventId));
  const checked = decideClearOfflineConflicts({ clear: evidence.clear, ratings, observations });
  if (
    checked.reports.length ||
    checked.decisions.length !== fresh.length ||
    checked.decisions.some(d => d.outcome !== 'user-choice-required')
  )
    return result('incomplete');
  const opposite = choice === 'discard' ? 'keep-new-facts' : 'discard';
  if (ids.some(id => settled.get(id) === opposite)) return result('dispute');
  if (!fresh.length) return result('duplicate');
  if (choice === 'discard') return result('ready', fresh);

  const byId = new Map(ratings.map(r => [r.ratingEventId, r]));
  const additions = fresh.map(id => byId.get(id)!);
  const all = [...effective, ...additions];
  if (new Set(all.map(r => r.source)).size !== 1) return result('requires-global-order');
  if (
    all.some(r => !Number.isSafeInteger(r.order) || Number(r.order) < 1) ||
    new Set(all.map(r => r.order)).size !== all.length
  )
    return result('ambiguous-order');
  return { status: 'ready', ids: fresh, replays: orderedFacts(additions), fullReplay: orderedFacts(all) };
}
