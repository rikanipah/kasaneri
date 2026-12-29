/** 清除与另一端离线新增评价的因果判定纯件：只凭清除身份与双向观察事实，不看时间戳、送达顺序或 ID 大小。 */

/** 一次明确清除的可信身份；本函数不验证来源真实性，由调用方保证。 */
export type ClearIdentity = {
  readonly cardId: string;
  readonly clearEventId: string;
  readonly source: string;
};

/** 争议评分事实；order 仅用于用户选择后的重算排序，不参与因果判定。 */
export type RatingFact = {
  readonly cardId: string;
  readonly ratingEventId: string;
  readonly source: string;
  readonly rating: number;
  readonly order?: number;
};

/** 绑定同卡与两个事件 ID 的双向观察事实；未见必须给出明确的否定证据。 */
export type ObservationFact = {
  readonly cardId: string;
  readonly clearEventId: string;
  readonly ratingEventId: string;
  readonly clearSawRating: boolean;
  readonly ratingSawClear: boolean;
};

export type ClearCausalOutcome = 'keep-cleared' | 'user-choice-required' | 'outside' | 'report-only';

export type ClearCausalReportReason =
  | 'no-trusted-clear-identity'
  | 'missing-observation'
  | 'misbound-observation'
  | 'contradictory-resend'
  | 'contradictory-observation'
  | 'same-source-unordered'
  | 'cyclic-evidence'
  | 'invalid-candidate'
  | 'invalid-choice'
  | 'not-pending'
  | 'missing-replay-order'
  | 'duplicate-replay-order';

export type ClearCandidate =
  | { readonly kind: 'clear'; readonly cardId: string; readonly clearEventId: string }
  | {
      readonly kind: 'rating';
      readonly cardId: string;
      readonly ratingEventId: string;
      readonly rating: number;
      readonly order: number | null;
    };

export type ClearCausalDecision = {
  readonly key: string;
  readonly cardId: string;
  readonly clearEventId: string;
  readonly ratingEventId: string;
  readonly outcome: ClearCausalOutcome;
  readonly candidates: readonly ClearCandidate[];
};

export type ClearCausalReport = {
  readonly reason: ClearCausalReportReason;
  readonly cardId: string | null;
  readonly ratingEventId: string | null;
  readonly detail: string;
};

export type ClearCausalResult = {
  readonly decisions: readonly ClearCausalDecision[];
  readonly reports: readonly ClearCausalReport[];
};

export type ClearCausalInput = {
  readonly clear: ClearIdentity;
  readonly ratings: readonly RatingFact[];
  readonly observations: readonly ObservationFact[];
};

export type ClearConflictChoice = 'defer' | 'discard' | 'keep-new-facts';

export type ClearChoicePlan = {
  readonly key: string;
  readonly choice: ClearConflictChoice;
  readonly writes: readonly ClearCandidate[];
  readonly replays: readonly ClearCandidate[];
  readonly report: ClearCausalReport | null;
};

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function sameRating(a: RatingFact, b: RatingFact): boolean {
  return (
    a.cardId === b.cardId && a.source === b.source && a.rating === b.rating && (a.order ?? null) === (b.order ?? null)
  );
}

/** 跨批稳定的冲突键；只由卡片、清除与评分三个身份组成。 */
export function clearConflictKey(cardId: string, clearEventId: string, ratingEventId: string): string {
  const encode = (id: string) => id.replaceAll('%', '%25').replaceAll('|', '%7C');
  return 'clear-conflict:' + [cardId, clearEventId, ratingEventId].map(encode).join('|');
}

function clearCandidate(clear: ClearIdentity): ClearCandidate {
  return { kind: 'clear', cardId: clear.cardId, clearEventId: clear.clearEventId };
}

function ratingCandidate(rating: RatingFact): ClearCandidate {
  return {
    kind: 'rating',
    cardId: rating.cardId,
    ratingEventId: rating.ratingEventId,
    rating: rating.rating,
    order: isPositiveInteger(rating.order) ? rating.order : null,
  };
}

/**
 * 在一次明确清除与同批评分上计算因果判定。
 * 判断只使用清除身份、评分身份与双向观察事实；缺任一项即只报告，不产生候选，也不自动选择。
 * 不同卡的评分被排除，不与本次清除合并。
 */
export function decideClearOfflineConflicts(input: ClearCausalInput): ClearCausalResult {
  const reports: ClearCausalReport[] = [];
  const decisions: ClearCausalDecision[] = [];
  const clear = input?.clear;
  if (!clear || !isText(clear.cardId) || !isText(clear.clearEventId) || !isText(clear.source)) {
    reports.push({
      reason: 'no-trusted-clear-identity',
      cardId: isText(clear?.cardId) ? clear.cardId : null,
      ratingEventId: null,
      detail: '缺少可信清除身份：卡片 ID、清除事件 ID 与来源身份必须齐备。',
    });
    return { decisions, reports };
  }

  const byRatingId = new Map<string, RatingFact[]>();
  for (const rating of input.ratings ?? []) {
    if (!rating || typeof rating !== 'object') continue;
    const id = isText(rating.ratingEventId) ? rating.ratingEventId : '';
    const list = byRatingId.get(id) ?? [];
    list.push(rating);
    byRatingId.set(id, list);
  }

  const observations = (input.observations ?? []).filter(entry => entry && typeof entry === 'object');

  for (const ratingEventId of [...byRatingId.keys()].sort()) {
    const list = byRatingId.get(ratingEventId)!;
    const first = list[0];
    if (!isText(ratingEventId) || list.some(entry => !sameRating(entry, first))) {
      reports.push({
        reason: 'contradictory-resend',
        cardId: isText(first.cardId) ? first.cardId : null,
        ratingEventId: isText(ratingEventId) ? ratingEventId : null,
        detail: '同一评分事件 ID 的重发内容互相矛盾。',
      });
      continue;
    }
    if (first.cardId !== clear.cardId) continue;
    if (!isText(first.source) || ![1, 2, 3, 4].includes(first.rating)) {
      reports.push({
        reason: 'contradictory-resend',
        cardId: clear.cardId,
        ratingEventId,
        detail: '评分事实缺少来源身份或评分数值。',
      });
      continue;
    }

    const bound = observations.filter(
      entry =>
        entry.cardId === clear.cardId &&
        entry.clearEventId === clear.clearEventId &&
        entry.ratingEventId === ratingEventId,
    );
    const misbound = observations.filter(
      entry =>
        (entry.ratingEventId === ratingEventId &&
          (entry.cardId !== clear.cardId || entry.clearEventId !== clear.clearEventId)) ||
        (entry.clearEventId === clear.clearEventId && entry.cardId !== clear.cardId),
    );
    if (misbound.length) {
      reports.push({
        reason: 'misbound-observation',
        cardId: clear.cardId,
        ratingEventId,
        detail: '观察事实的卡片、清除或评分绑定与实际身份不一致。',
      });
      continue;
    }
    if (!bound.length) {
      reports.push({
        reason: 'missing-observation',
        cardId: clear.cardId,
        ratingEventId,
        detail: '缺少绑定同卡与两个事件 ID 的双向观察事实。',
      });
      continue;
    }
    const fact = bound[0];
    if (
      typeof fact.clearSawRating !== 'boolean' ||
      typeof fact.ratingSawClear !== 'boolean' ||
      bound.some(entry => entry.clearSawRating !== fact.clearSawRating || entry.ratingSawClear !== fact.ratingSawClear)
    ) {
      reports.push({
        reason: 'contradictory-observation',
        cardId: clear.cardId,
        ratingEventId,
        detail: '同一组观察事实缺失或互相矛盾。',
      });
      continue;
    }

    const key = clearConflictKey(clear.cardId, clear.clearEventId, ratingEventId);
    if (fact.clearSawRating && !fact.ratingSawClear) {
      decisions.push({
        key,
        cardId: clear.cardId,
        clearEventId: clear.clearEventId,
        ratingEventId,
        outcome: 'keep-cleared',
        candidates: [clearCandidate(clear)],
      });
      continue;
    }
    if (!fact.clearSawRating && fact.ratingSawClear) {
      decisions.push({
        key,
        cardId: clear.cardId,
        clearEventId: clear.clearEventId,
        ratingEventId,
        outcome: 'outside',
        candidates: [],
      });
      continue;
    }
    if (fact.clearSawRating && fact.ratingSawClear) {
      reports.push({
        reason: 'cyclic-evidence',
        cardId: clear.cardId,
        ratingEventId,
        detail: '双向观察事实互为已见，构成循环证据。',
      });
      continue;
    }
    if (first.source === clear.source) {
      reports.push({
        reason: 'same-source-unordered',
        cardId: clear.cardId,
        ratingEventId,
        detail: '同来源的清除与评分无法排序，不自动选择。',
      });
      continue;
    }
    decisions.push({
      key,
      cardId: clear.cardId,
      clearEventId: clear.clearEventId,
      ratingEventId,
      outcome: 'user-choice-required',
      candidates: [clearCandidate(clear), ratingCandidate(first)],
    });
  }

  return { decisions, reports };
}

/**
 * 把用户选择翻译成落地计划；任何选择都不恢复已清除的旧历史或旧快照。
 * 暂不选择时有效写入与重算序列都为空。
 */
export function planClearConflictChoice(decision: ClearCausalDecision, choice: ClearConflictChoice): ClearChoicePlan {
  const key = decision?.key ?? '';
  const empty: ClearChoicePlan = { key, choice, writes: [], replays: [], report: null };
  if (choice !== 'defer' && choice !== 'discard' && choice !== 'keep-new-facts') {
    return {
      ...empty,
      report: {
        reason: 'invalid-choice',
        cardId: decision?.cardId ?? null,
        ratingEventId: decision?.ratingEventId ?? null,
        detail: '无法识别的清除冲突选择。',
      },
    };
  }
  if (!decision || decision.outcome !== 'user-choice-required') {
    return {
      ...empty,
      report: {
        reason: 'not-pending',
        cardId: decision?.cardId ?? null,
        ratingEventId: decision?.ratingEventId ?? null,
        detail: '该判定不处于待用户选择状态。',
      },
    };
  }
  if (choice === 'defer' || choice === 'discard') return empty;
  const ratings = (Array.isArray(decision.candidates) ? decision.candidates : []).filter(
    (candidate): candidate is Extract<ClearCandidate, { kind: 'rating' }> => candidate?.kind === 'rating',
  );
  if (
    !ratings.some(r => r.ratingEventId === decision.ratingEventId) ||
    ratings.some(r => r.cardId !== decision.cardId || !isText(r.ratingEventId) || ![1, 2, 3, 4].includes(r.rating)) ||
    new Set(ratings.map(r => r.ratingEventId)).size !== ratings.length
  ) {
    return {
      ...empty,
      report: {
        reason: 'invalid-candidate',
        cardId: decision.cardId,
        ratingEventId: decision.ratingEventId,
        detail: '候选评分无效或不属于当前卡片。',
      },
    };
  }
  const missing = ratings.filter(candidate => !isPositiveInteger(candidate.order));
  if (missing.length) {
    return {
      ...empty,
      report: {
        reason: 'missing-replay-order',
        cardId: decision.cardId,
        ratingEventId: decision.ratingEventId,
        detail: '保留新增评价事实需要每条评分带显式重算顺序。',
      },
    };
  }
  const orders = new Map<number, number>();
  for (const candidate of ratings) {
    const order = candidate.order as number;
    orders.set(order, (orders.get(order) ?? 0) + 1);
  }
  if ([...orders.values()].some(count => count > 1)) {
    return {
      ...empty,
      report: {
        reason: 'duplicate-replay-order',
        cardId: decision.cardId,
        ratingEventId: decision.ratingEventId,
        detail: '重算顺序出现并列，无法确定重放次序。',
      },
    };
  }
  const replays = ratings
    .map(({ kind, cardId, ratingEventId, rating, order }) => ({ kind, cardId, ratingEventId, rating, order }))
    .sort((a, b) => (a.order as number) - (b.order as number));
  return { key, choice, writes: replays, replays, report: null };
}
