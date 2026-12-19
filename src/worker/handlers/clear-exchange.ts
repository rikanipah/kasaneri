/** 同步仅传递清除与选择的凭据。两端各自核对原始事实，接收端的旧历史留到确认后才清除。 */
import { t } from '../../core/i18n';
import type { Repository } from '../../core/model';
import { record, invalid } from '../../data/contracts';
import {
  applyClearMarkers,
  applyMatchedClear,
  collectClearMarkers,
  pendingExtraReviews,
} from '../../study/clear-exchange';
import { replayClearedRatings } from '../../study/clear-replay';
import {
  applyClearDecisions,
  clearEvidenceDigest,
  clearRatingEvidence,
  collectClearDecisions,
  collectSyncOps,
  pendingClearDecisions,
  settleMatchedDecision,
} from '../../sync/op-reducers';

function matchOffline(db: Repository) {
  let applied = 0;
  for (const proof of pendingClearDecisions(db)) {
    const { cardId, clearId, digest, count } = proof;
    const ids = pendingExtraReviews(db, cardId, clearId, count);
    if (!ids || ids.length !== count) continue;
    const evidence = [];
    for (let i = 0; i < ids.length; i += 5000) {
      const ops = collectSyncOps(db, ids.slice(i, i + 5000));
      for (const op of ops) evidence.push(clearRatingEvidence(op, clearId));
    }
    if (evidence.length !== count || clearEvidenceDigest(cardId, clearId, evidence) !== digest) continue;
    applyMatchedClear(db, cardId, clearId, ids);
    settleMatchedDecision(db, proof, evidence, replayClearedRatings);
    applied++;
  }
  return applied;
}

export function clearExchange(db: Repository, payload: unknown) {
  const { kind, items, offset } = record(payload);
  if (!db.ascendingTodoPriority || (kind !== 'markers' && kind !== 'decisions')) invalid();
  if (items === undefined) {
    if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) invalid();
    const list = kind === 'markers' ? collectClearMarkers(db) : collectClearDecisions(db);
    const page = list.slice(offset, offset + 64);
    return { applied: 0, items: page, more: offset + page.length < list.length };
  }
  if (!Array.isArray(items) || items.length > 64 || offset !== undefined) invalid();
  if (kind === 'markers' && items.some(item => typeof item?.at !== 'number' || item.at > Date.now() + 120000))
    throw Error(t('同步数据无效。'));
  return db.transaction(() => {
    const marks = kind === 'markers' ? applyClearMarkers(db, items) : { applied: 0, disputed: 0 };
    if (kind === 'markers') return marks;
    const choices = applyClearDecisions(db, items, replayClearedRatings);
    return { applied: marks.applied + choices.applied + matchOffline(db), disputed: marks.disputed + choices.disputed };
  });
}
