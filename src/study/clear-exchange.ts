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
  resetPriority?: number;
  continuity?: { receipt: string; proof: string };
};
type Pending = { marker: ClearMarker; disputed: boolean };
const handlers = new WeakMap<Repository, (marker: ClearMarker) => void>();
const changed = () => Error(t('清除冲突已变化，请刷新后再试。'));
type PendingReader = {
  readonly getSetting: (key: `clearMarkerPending:${string}`) => unknown;
};
type PriorReader = {
  getSetting(key: `clearMarker:${string}` | `clearOriginHash:${string}`): unknown;
};
type CapturedMarker = ClearMarker & { origin?: string };
type MarkerBaseReader = Parameters<typeof exchangeBaseline>[0] & Parameters<typeof localClearId>[0];
type ExtraReader = MarkerBaseReader &
  Pick<Repository, 'ascendingTodoPriority'> &
  Parameters<typeof competingClearMarkers>[0];

const pendingKey = (event: string): `clearMarkerPending:${string}` => `clearMarkerPending:${event}`;
const markerKey = (event: string) => `clearMarker:${event}` as const;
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
  const marker: ClearMarker = { cardId, clearId, previous, at, digest, reviewCount };
  const priority = (input as ClearMarker).resetPriority;
  if (priority !== undefined) {
    if (!Number.isInteger(priority) || priority < 1 || priority > 10) return null;
    if (priority !== 5) marker.resetPriority = priority;
  }
  const link = (input as ClearMarker).continuity;
  if (link !== undefined) {
    if (!previous || reviewCount || !isDigest(link?.receipt) || !isDigest(link?.proof)) return null;
    marker.continuity = { receipt: link.receipt, proof: link.proof };
  }
  return marker;
}

function fingerprint(marker: ClearMarker, base: ReturnType<typeof exchangeBaseline>) {
  const { cardId, clearId, previous, at, reviewCount } = marker;
  const hash = createHash('sha256');
  hash.update(JSON.stringify([cardId, clearId, previous, at, reviewCount, base.identity, base.ledger]));
  // 旧凭据省略优先度，始终表示 5，保持原摘要不变。
  if (marker.resetPriority !== undefined) hash.update(JSON.stringify(['priority', marker.resetPriority]));
  const ratings = base.reviews
    .slice(0, reviewCount)
    .sort((a, b) => (a.event < b.event ? -1 : a.event > b.event ? 1 : 0));
  for (const r of ratings) hash.update(JSON.stringify([r.event, r.at, r.rating, r.undone]));
  return hash.digest('hex');
}

function isDigest(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

// 旧端转发可能只保留基本字段。补充凭据不改变已生效的清除身份。
function coreMarker(marker: ClearMarker) {
  const { cardId, clearId, previous, at, digest, reviewCount } = marker;
  return { cardId, clearId, previous, at, digest, reviewCount, resetPriority: marker.resetPriority };
}

type Baseline = ReturnType<typeof exchangeBaseline>;
const originKey = (event: string) => `clearOriginHash:${event}` as const;

// 只留下按清除编号绑定的摘要。接收端用自己的全部历史复算，不保留上一代的时间、次数或快照。
function originHash(cardId: string, clearId: string, base: Baseline) {
  return fingerprint({ cardId, clearId, previous: null, at: 0, digest: '', reviewCount: base.reviews.length }, base);
}

function eligible(base: Baseline) {
  const row = base.identity;
  return !base.unresolved && row?.kind === 'cloze' && row.review === 1 && row.push === 0 && !row.held;
}

function linkProof(marker: ClearMarker, receipt: string, origin: string) {
  return hash([coreMarker(marker), receipt, origin]);
}

function sameMarker(a: ClearMarker | null, b: ClearMarker) {
  return (
    a &&
    hash(coreMarker(a)) === hash(coreMarker(b)) &&
    (!a.continuity ||
      !b.continuity ||
      (a.continuity.proof === b.continuity.proof && a.continuity.receipt === b.continuity.receipt))
  );
}

function matchesFirstClear(db: ExtraReader & PendingReader, marker: ClearMarker, base: Baseline) {
  const { cardId, previous, continuity } = marker;
  if (
    !previous ||
    !continuity ||
    marker.reviewCount !== 0 ||
    db.getSetting(pendingKey(previous)) ||
    competingClearMarkers(db, cardId, null, marker.clearId).length
  )
    return false;
  if (!eligible(base)) return false;
  // 两次归零之间可能改过默认值。只用摘要核对上一代，不保存旧优先度。
  if (linkProof(marker, continuity.receipt, originHash(cardId, previous, base)) !== continuity.proof) return false;
  for (let priority = 1; priority <= 10; priority++) {
    const cleared = { ...base, identity: { ...base.identity, priority }, reviews: [], ledger: [] };
    if (fingerprint(marker, cleared) === marker.digest) return true;
  }
  return false;
}

export function captureClearMarker(
  db: MarkerBaseReader & PriorReader,
  cardId: string,
  at: number,
  priority = 5,
): CapturedMarker {
  const base = exchangeBaseline(db, cardId);
  const marker: ClearMarker = {
    cardId,
    clearId: 'clear:' + randomUUID(),
    previous: localClearId(db, cardId),
    at,
    digest: '',
    reviewCount: base.reviews.length,
  };
  if (priority !== 5) marker.resetPriority = priority;
  marker.digest = fingerprint(marker, base);
  if (!eligible(base)) return marker;
  if (!marker.previous) {
    // 与清除操作同一事务，第二次清除后连同前代一起退役。
    return { ...marker, origin: originHash(cardId, marker.clearId, base) };
  } else if (!base.reviews.length && !base.ledger.length) {
    const prior = parseMarker(db.getSetting(markerKey(marker.previous)));
    const origin = db.getSetting(originKey(marker.previous));
    if (
      prior &&
      base.identity?.priority === (prior.resetPriority ?? 5) &&
      prior.cardId === cardId &&
      prior.clearId === marker.previous &&
      !prior.previous &&
      isDigest(origin)
    ) {
      const receipt = hash(coreMarker(prior));
      marker.continuity = { receipt, proof: linkProof(marker, receipt, origin) };
    }
  }
  return marker;
}

export function persistClearMarker(db: Repository, { origin, ...marker }: CapturedMarker) {
  if (origin) {
    const key = originKey(marker.clearId);
    db.setSetting(key, origin);
    if (db.getSetting(key) !== origin) throw changed();
  }
  if (!insertClearOperation(db, marker.clearId, marker.cardId, marker.at)) throw changed();
  const key = markerKey(marker.clearId);
  db.setSetting(key, marker);
  if (JSON.stringify(db.getSetting(key)) !== JSON.stringify(marker)) throw changed();
  if (marker.previous) {
    const old = markerKey(marker.previous);
    const prior = db.getSetting(old);
    const parsed = parseMarker(prior);
    const receipt = parsed ? hash(coreMarker(parsed)) : prior ? hash(prior) : marker.continuity?.receipt;
    if (receipt) {
      db.setSetting(old, receipt);
      if (db.getSetting(old) !== receipt) throw changed();
    }
    deleteSetting(db, originKey(marker.previous));
    if (db.getSetting(originKey(marker.previous)) !== null) throw changed();
  }
  deleteSetting(db, pendingKey(marker.clearId));
  if (db.getSetting(pendingKey(marker.clearId))) throw changed();
  releaseAfterClear(db, marker.cardId, marker.clearId);
}

export function collectClearMarkers(
  db: Pick<Repository, 'ascendingTodoPriority'> & Parameters<typeof activeClearMarkers>[0],
): ClearMarker[] {
  if (!db.ascendingTodoPriority) return [];
  const result: ClearMarker[] = [];
  for (const row of activeClearMarkers(db)) {
    const marker = parseMarker(JSON.parse(String(row.marker)));
    if (marker && marker.cardId === row.id && marker.clearId === row.event && marker.at === row.at) result.push(marker);
  }
  return result;
}

// 接收端额外的复习必须是连续、无撤销且观察过相同前代的后缀。不同库的前史写入次序可不同。
function extras(db: ExtraReader & PendingReader, marker: ClearMarker, expected = 0): string[] | null {
  const { cardId, previous } = marker;
  const local = localClearId(db, cardId);
  if (!db.ascendingTodoPriority || competingClearMarkers(db, cardId, previous, marker.clearId).length) return null;
  const base = exchangeBaseline(db, cardId);
  if (!base.identity || base.identity.held || base.unresolved) return null;
  let reviewCount = marker.reviewCount;
  if (previous === local) {
    if (base.reviews.length < reviewCount || fingerprint(marker, base) !== marker.digest) return null;
  } else {
    // 只有用户决定中的数量能划出新增后缀。无决定时必须匹配全量历史。
    if (local !== null || !Number.isSafeInteger(expected) || expected < 0 || expected > base.reviews.length)
      return null;
    reviewCount = base.reviews.length - expected;
    if (!matchesFirstClear(db, marker, { ...base, reviews: base.reviews.slice(0, reviewCount) })) return null;
  }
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
      if (seen?.cardId !== cardId || seen.eventId !== row.event || seen.clearId !== local || seen.previous !== prior)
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

function pending(db: PendingReader, cardId: string, clearId: string) {
  const entry = db.getSetting(pendingKey(clearId)) as Pending | null;
  const marker = parseMarker(entry?.marker);
  if (!marker || marker.cardId !== cardId || marker.clearId !== clearId || entry?.disputed !== false) return null;
  return marker;
}

export function pendingExtraReviews(db: PendingReader & ExtraReader, cardId: string, clearId: string, expected = 0) {
  const marker = pending(db, cardId, clearId);
  return marker ? extras(db, marker, expected) : null;
}

export function applyMatchedClear(db: Repository, cardId: string, clearId: string, ids: string[]) {
  const marker = pending(db, cardId, clearId);
  const actual = marker && extras(db, marker, ids.length);
  const clear = handlers.get(db);
  if (
    !clear ||
    !marker ||
    (marker.continuity &&
      marker.previous &&
      localClearId(db, cardId) === null &&
      db.getSetting(markerKey(marker.previous))) ||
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
  const entries = new Map<string, { marker: ClearMarker; applied: unknown }>();
  const forks = new Set<string>();
  const byCard = new Map<string, string>();
  return db.transaction(() => {
    for (const raw of items) {
      const marker = parseMarker(raw);
      if (!marker) {
        result.disputed++;
        continue;
      }
      // 已核实的归档凭据先排除，避免误报同批当前代分叉。
      const archived = db.getSetting(markerKey(marker.clearId));
      if (typeof archived === 'string' && archived === hash(coreMarker(marker))) continue;
      const known = entries.get(marker.clearId)?.marker;
      if (known && !sameMarker(known, marker)) forks.add(marker.clearId);
      const other = byCard.get(marker.cardId);
      if (other && other !== marker.clearId) {
        forks.add(other);
        forks.add(marker.clearId);
      }
      entries.set(marker.clearId, { marker: known?.continuity ? known : marker, applied: archived });
      byCard.set(marker.cardId, marker.clearId);
    }
    for (const { marker, applied } of entries.values()) {
      const { cardId, clearId, previous } = marker;
      const current = parseMarker(applied);
      if (sameMarker(current, marker) && !forks.has(clearId)) continue;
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
        (!!prior && !sameMarker(parseMarker(prior.marker), marker)) ||
        !!(marker.continuity && previous && local === null && db.getSetting(markerKey(previous))) ||
        (local !== null && local !== previous);
      const clear = handlers.get(db);
      if (!disputed && clear && extras(db, marker)?.length === 0) {
        clear(marker);
        result.applied++;
      } else {
        db.setSetting(pendingKey(clearId), {
          marker: prior && (prior.marker?.continuity || disputed) ? prior.marker : marker,
          disputed,
        });
        if (disputed) result.disputed++;
        else result.deferred++;
      }
    }
    return result;
  });
}
