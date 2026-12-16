/** 复习评价进入日志前核对它实际观察过的清除事件。缺证据和矛盾重发都不写入排程。 */
import type { Repository } from '../../core/model';
import { localClearId, hasRecordedReview } from '../store';
import type { SyncOp } from './pure-op-reducer';

type Observation = { cardId?: unknown; eventId?: unknown; clearId?: unknown; previous?: unknown };
function observation(op: SyncOp) {
  try {
    const value: Observation = JSON.parse(op.details)?.clearObservation;
    if (value?.cardId !== op.nodeId || value?.eventId !== op.id) return;
    const { clearId, previous } = value;
    if (clearId !== null && (typeof clearId !== 'string' || !/^clear:[\da-f-]{36}$/i.test(clearId))) return;
    if (previous !== null && (typeof previous !== 'string' || !/^[-\w:]{8,80}$/.test(previous) || previous === op.id))
      return;
    return { clearId, previous };
  } catch {
    return;
  }
}

export function stageUnobservedRating(db: Repository, op: SyncOp) {
  if (op.kind !== 'fsrs' || !db.ascendingTodoPriority) return false;
  const clearId = localClearId(db, op.nodeId);
  if (hasRecordedReview(db, op.nodeId, op.id)) return false;
  const seen = observation(op);
  if (seen?.clearId && seen.clearId !== clearId) {
    const pending = db.getSetting('clearMarkerPending:' + seen.clearId) as { marker?: { cardId?: string } } | null;
    if (pending?.marker?.cardId === op.nodeId) {
      const key = 'clearAfter:' + seen.clearId + ':' + op.id;
      if (!db.getSetting(key)) db.setSetting(key, op);
      return true;
    }
  }
  if (!clearId) return false;
  const key = 'clearRatingPending:' + op.id;
  const prior = db.getSetting(key) as { fact?: unknown; disputed?: boolean } | null;
  if (!prior && seen?.clearId === clearId) return false;
  const { fact, disputed } = clearRatingEvidence(op, clearId);
  if (!prior) {
    db.setSetting(key, { clearId, fact, disputed });
  } else if (!prior.disputed && JSON.stringify(prior.fact) !== JSON.stringify(fact)) {
    db.setSetting(key, { ...prior, disputed: true, contradiction: fact });
  }
  return true;
}

export function clearRatingEvidence(op: SyncOp, clearId: string) {
  const seen = observation(op);
  const validRating = typeof op.rating === 'number' && [1, 2, 3, 4].includes(op.rating);
  const validUndo = op.undoneAt == null || Number.isSafeInteger(op.undoneAt);
  const fact = {
    cardId: op.nodeId,
    eventId: op.id,
    at: op.reviewedAt,
    rating: validRating ? op.rating : null,
    undoneAt: validUndo ? (op.undoneAt ?? null) : null,
    seen: seen ?? null,
  };
  return { clearId, fact, disputed: !validRating || !validUndo || !Number.isSafeInteger(op.reviewedAt) };
}
