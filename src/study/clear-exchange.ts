/** 交换按卡片和清除代次绑定的不可逆清除凭据，不传输清除前的快照。 */
import { createHash, randomUUID } from 'node:crypto';
import { t } from '../core/i18n';
import type { Repository } from '../core/model';
import { deleteSetting, insertClearOperation, localClearId } from '../sync/store';
import { releaseAfterClear, activeClearMarkers, competingClearMarkers, exchangeBaseline } from './store';

export type ClearMarker = {
  cardId: string;
  clearId: string;
  previous: string | null;
  at: number;
  digest: string;
  reviewCount: number;
};
type Pending = { marker: ClearMarker; disputed: boolean };
const handlers = new WeakMap<Repository, (marker: ClearMarker) => void>();
const changed = () => Error(t('清除冲突已变化，请刷新后再试。'));
const pendingKey = (event: string) => 'clearMarkerPending:' + event;
const markerKey = (event: string) => 'clearMarker:' + event;
const validClear = /^clear:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

export function bindClearExchange(db: Repository, clear: (marker: ClearMarker) => void) {
  handlers.set(db, clear);
}

function parseMarker(input: unknown): ClearMarker | null {
  if (!input || typeof input !== 'object') return null;
  const { cardId, clearId, previous, at, digest, reviewCount } = input as ClearMarker;
  if (
    typeof cardId !== 'string' ||
    !cardId.trim() ||
    cardId.length > 256 ||
    typeof clearId !== 'string' ||
    !validClear.test(clearId) ||
    (previous !== null && (typeof previous !== 'string' || !validClear.test(previous) || previous === clearId)) ||
    !Number.isSafeInteger(at) ||
    at < 1 ||
    at > 253402207200000 ||
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(digest) ||
    !Number.isSafeInteger(reviewCount) ||
    reviewCount < 0
  )
    return null;
  return { cardId, clearId, previous, at, digest, reviewCount };
}

function fingerprint(marker: ClearMarker, base: ReturnType<typeof exchangeBaseline>) {
  const { cardId, clearId, previous, at, reviewCount } = marker;
  const hash = createHash('sha256');
  hash.update(JSON.stringify([cardId, clearId, previous, at, reviewCount, base.identity, base.ledger]));
  const ratings = base.reviews
    .slice(0, reviewCount)
    .sort((a, b) => (a.event < b.event ? -1 : a.event > b.event ? 1 : 0));
  for (const r of ratings) hash.update(JSON.stringify([r.event, r.at, r.rating, r.undone]));
  return hash.digest('hex');
}

export function captureClearMarker(db: Repository, cardId: string, at: number): ClearMarker {
  const base = exchangeBaseline(db, cardId);
  const marker = {
    cardId,
    clearId: 'clear:' + randomUUID(),
    previous: localClearId(db, cardId),
    at,
    digest: '',
    reviewCount: base.reviews.length,
  };
  marker.digest = fingerprint(marker, base);
  return marker;
}

export function persistClearMarker(db: Repository, marker: ClearMarker) {
  if (!insertClearOperation(db, marker.clearId, marker.cardId, marker.at)) throw changed();
  const key = markerKey(marker.clearId);
  db.setSetting(key, marker);
  if (JSON.stringify(db.getSetting(key)) !== JSON.stringify(marker)) throw changed();
  if (marker.previous) {
    const old = markerKey(marker.previous);
    const prior = db.getSetting(old);
    if (prior) {
      const receipt = createHash('sha256').update(JSON.stringify(prior)).digest('hex');
      db.setSetting(old, receipt);
      if (db.getSetting(old) !== receipt) throw changed();
    }
  }
  deleteSetting(db, pendingKey(marker.clearId));
  if (db.getSetting(pendingKey(marker.clearId))) throw changed();
  releaseAfterClear(db, marker.cardId, marker.clearId);
}

export function collectClearMarkers(db: Repository): ClearMarker[] {
  if (!db.ascendingTodoPriority) return [];
  const result: ClearMarker[] = [];
  for (const row of activeClearMarkers(db)) {
    const marker = parseMarker(JSON.parse(String(row.marker)));
    if (marker && marker.cardId === row.id && marker.clearId === row.event && marker.at === row.at) result.push(marker);
  }
  return result;
}

// 接收端额外的复习必须是连续、无撤销且观察过相同前代的后缀。不同库的前史写入次序可不同。
function extras(db: Repository, marker: ClearMarker): string[] | null {
  const { cardId, reviewCount, previous } = marker;
  if (
    !db.ascendingTodoPriority ||
    previous !== localClearId(db, cardId) ||
    competingClearMarkers(db, cardId, previous, marker.clearId).length
  )
    return null;
  const base = exchangeBaseline(db, cardId);
  if (
    !base.identity ||
    base.identity.held ||
    base.unresolved ||
    base.reviews.length < reviewCount ||
    fingerprint(marker, base) !== marker.digest
  )
    return null;
  if (base.reviews.length === reviewCount) return [];
  if (base.identity.kind !== 'cloze' || base.identity.review !== 1 || base.identity.push !== 0) return null;
  const ids: string[] = [];
  let prior: string | null = null;
  for (let i = 0; i < reviewCount; i++) if (base.reviews[i].undone === null) prior = base.reviews[i].event;
  let last = 0;
  for (const row of base.reviews.slice(reviewCount)) {
    if (
      !row.observed ||
      row.undone !== null ||
      ![1, 2, 3, 4].includes(row.rating) ||
      !Number.isSafeInteger(row.at) ||
      row.at < 1 ||
      row.at < last ||
      row.at > 253402207200000
    )
      return null;
    try {
      const seen = JSON.parse(row.observed);
      if (seen?.cardId !== cardId || seen.eventId !== row.event || seen.clearId !== previous || seen.previous !== prior)
        return null;
    } catch {
      return null;
    }
    last = row.at;
    prior = row.event;
    ids.push(row.event);
  }
  return ids;
}

function pending(db: Repository, cardId: string, clearId: string) {
  const entry = db.getSetting(pendingKey(clearId)) as Pending | null;
  const marker = parseMarker(entry?.marker);
  if (!marker || marker.cardId !== cardId || marker.clearId !== clearId || entry?.disputed !== false) return null;
  return marker;
}

export function pendingExtraReviews(db: Repository, cardId: string, clearId: string) {
  const marker = pending(db, cardId, clearId);
  return marker ? extras(db, marker) : null;
}

export function applyMatchedClear(db: Repository, cardId: string, clearId: string, ids: string[]) {
  const marker = pending(db, cardId, clearId);
  const actual = marker && extras(db, marker);
  const clear = handlers.get(db);
  if (
    !clear ||
    !marker ||
    !actual ||
    !actual.length ||
    ids.length !== actual.length ||
    actual.some((id, i) => id !== ids[i])
  )
    throw changed();
  clear(marker);
}

export function applyClearMarkers(db: Repository, items: unknown) {
  if (!Array.isArray(items)) throw changed();
  const result = { applied: 0, deferred: 0, disputed: 0 };
  const entries = new Map<string, ClearMarker>();
  const forks = new Set<string>();
  const byCard = new Map<string, string>();
  for (const raw of items) {
    const marker = parseMarker(raw);
    if (!marker) {
      result.disputed++;
      continue;
    }
    const known = entries.get(marker.clearId);
    if (known && JSON.stringify(known) !== JSON.stringify(marker)) forks.add(marker.clearId);
    const other = byCard.get(marker.cardId);
    if (other && other !== marker.clearId) {
      forks.add(other);
      forks.add(marker.clearId);
    }
    entries.set(marker.clearId, marker);
    byCard.set(marker.cardId, marker.clearId);
  }
  return db.transaction(() => {
    for (const marker of entries.values()) {
      const { cardId, clearId, previous } = marker;
      const applied = db.getSetting(markerKey(clearId));
      if (typeof applied === 'string' && applied === createHash('sha256').update(JSON.stringify(marker)).digest('hex'))
        continue;
      if (applied && JSON.stringify(applied) === JSON.stringify(marker) && !forks.has(clearId)) continue;
      const prior = db.getSetting(pendingKey(clearId)) as Pending | null;
      const local = localClearId(db, cardId);
      // 两个清除共享同一个前代。即使分包到达，也不能由后到的请求覆盖先到的待决分支。
      const others = competingClearMarkers(db, cardId, previous, clearId);
      for (const row of others) {
        const other = JSON.parse(row.value) as Pending;
        if (!other.disputed) db.setSetting(row.key, { ...other, disputed: true });
      }
      const disputed =
        !!applied ||
        !!others.length ||
        forks.has(clearId) ||
        !!prior?.disputed ||
        (!!prior && JSON.stringify(prior.marker) !== JSON.stringify(marker)) ||
        (local !== null && local !== previous);
      const clear = handlers.get(db);
      if (!disputed && clear && extras(db, marker)?.length === 0) {
        clear(marker);
        result.applied++;
      } else {
        db.setSetting(pendingKey(clearId), { marker: prior?.marker ?? marker, disputed });
        if (disputed) result.disputed++;
        else result.deferred++;
      }
    }
    return result;
  });
}
