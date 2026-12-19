/** 按卡片裁决清除后收到的离线评价，令牌绑定清除周期、完整待决集合及可重算的本机基线。 */
import { createHash } from 'node:crypto';
import { t } from '../../core/i18n';
import type { Repository } from '../../core/model';
import {
  clearEventFree,
  clearReviewBase,
  erasePendingRating,
  insertClearDecision,
  knownClearedReview,
  localClearId,
  pendingClearRows,
  replayedRatings,
  retireDiscardedRating,
} from '../store';

type Rating = { eventId: string; at: number; rating: number };
type Evidence = {
  clearId: string;
  disputed: boolean;
  contradiction?: unknown;
  fact: Rating & {
    cardId: string;
    undoneAt: number | null;
    seen: { clearId: string | null; previous: string | null } | null;
  };
};
type Entry = { key: `clearRatingPending:${string}`; value: string; evidence: Evidence };
type Choice = { cardId: string; token: string; choice: 'discard' | 'keep' };
type Replay = (db: Repository, id: string, facts: Rating[]) => void;
const eventPattern = /^[-\w:]{8,80}$/;
const clearPattern = /^clear:[\da-f-]{36}$/i;
const changed = () => Error(t('清除冲突已变化，请刷新后再试。'));

function groups(db: Parameters<typeof pendingClearRows>[0], only?: string) {
  const result = new Map<string, Entry[]>();
  for (const row of pendingClearRows(db)) {
    const evidence = JSON.parse(row.value) as Evidence;
    const cardId = evidence?.fact?.cardId;
    if (typeof cardId !== 'string' || !cardId) throw changed();
    const key = `clearRatingPending:${evidence.fact.eventId}` as const;
    if (row.key !== key) throw changed();
    if (only !== undefined && only !== cardId) continue;
    const entries = result.get(cardId) ?? [];
    entries.push({ key, value: row.value, evidence });
    result.set(cardId, entries);
  }
  return result;
}

// 时间戳只作一致性校验，不能用来给并发分叉强行排序。相同毫秒仍可按明确前驱串联。
function ordered(
  db: Parameters<typeof knownClearedReview>[0],
  cardId: string,
  clearId: string,
  entries: Entry[],
): Rating[] | null {
  const ids = new Set(entries.map(row => row.evidence.fact.eventId));
  const successors = new Map<string | null, Rating>();
  let root: string | null | undefined;
  const observed = entries[0].evidence.fact.seen?.clearId;
  if (observed === undefined || observed === clearId || (observed !== null && !clearPattern.test(observed)))
    return null;
  for (const { evidence } of entries) {
    const { eventId, at, rating, seen, undoneAt } = evidence.fact;
    if (
      evidence.clearId !== clearId ||
      evidence.disputed !== false ||
      evidence.contradiction !== undefined ||
      undoneAt !== null ||
      !seen ||
      seen.clearId !== observed ||
      !Number.isSafeInteger(at) ||
      at <= 0 ||
      at > 253402207200000 ||
      ![1, 2, 3, 4].includes(rating)
    )
      return null;
    const prev = seen.previous;
    if (successors.has(prev)) return null;
    if (prev === null || !ids.has(prev)) {
      if (root !== undefined || (prev !== null && (!eventPattern.test(prev) || !knownClearedReview(db, cardId, prev))))
        return null;
      root = prev;
    }
    successors.set(prev, { eventId, at, rating });
  }
  if (root === undefined) return null;
  const sequence: Rating[] = [];
  let cursor: string | null = root;
  while (successors.has(cursor)) {
    const fact: Rating = successors.get(cursor)!;
    if (fact.at < (sequence.at(-1)?.at ?? 0)) return null;
    successors.delete(cursor);
    sequence.push(fact);
    cursor = fact.eventId;
  }
  return sequence.length === entries.length ? sequence : null;
}

type ClearPlanReader = Parameters<typeof localClearId>[0] &
  Parameters<typeof clearReviewBase>[0] &
  Parameters<typeof clearEventFree>[0] &
  Parameters<typeof knownClearedReview>[0];
function plan(db: ClearPlanReader, cardId: string, entries: Entry[]) {
  const clearId = localClearId(db, cardId);
  const base = clearId && clearReviewBase(db, cardId, clearId);
  const hash = createHash('sha256').update(JSON.stringify([cardId, clearId, base]));
  for (const { key, value } of entries) hash.update(JSON.stringify([key, value]));
  const free = entries.every(
    ({ evidence: { fact } }) =>
      typeof fact.eventId === 'string' && eventPattern.test(fact.eventId) && clearEventFree(db, fact.eventId),
  );
  const facts = free && clearId && base ? ordered(db, cardId, clearId, entries) : null;
  return { clearId, token: hash.digest('hex'), free, facts };
}

// 同步只对照事实与清除身份。SQLite 行号、接收顺序和本机排程版本不参与摘要。
export function clearEvidenceDigest(cardId: string, clearId: string, evidence: readonly unknown[]): string {
  const canonical = (_key: string, value: unknown): unknown => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  };
  const sorted = evidence.map(item => JSON.stringify(item, canonical)).sort();
  return createHash('sha256')
    .update(JSON.stringify(['clear-rating-v1', cardId, clearId, sorted]))
    .digest('hex');
}

function batchDigest(cardId: string, clearId: string, entries: Entry[]) {
  return clearEvidenceDigest(
    cardId,
    clearId,
    entries.map(entry => entry.evidence),
  );
}

/** 仅用于已获得本地清除身份的库。返回值在执行前仍须重新校验令牌。 */
export function pendingClearProofs(db: ClearPlanReader & Parameters<typeof pendingClearRows>[0]) {
  const proofs = new Map<string, { token: string; count: number; canKeep: boolean }>();
  for (const [cardId, entries] of groups(db)) {
    const { clearId, token, free, facts } = plan(db, cardId, entries);
    if (!free || !clearId || entries.some(row => row.evidence.clearId !== clearId)) continue;
    proofs.set(batchDigest(cardId, clearId, entries), { token, count: entries.length, canKeep: !!facts });
  }
  return proofs;
}

export function listClearRatings(
  db: Parameters<typeof pendingClearProofs>[0] & Readonly<Pick<Repository, 'ascendingTodoPriority' | 'transaction'>>,
) {
  if (!db.ascendingTodoPriority) return [];
  return db.transaction(() =>
    Array.from(groups(db), ([cardId, entries]) => {
      const { token, facts } = plan(db, cardId, entries);
      return { cardId, token, count: entries.length, canKeep: !!facts };
    }),
  );
}

export function resolveClearRatings(db: Repository, input: Choice, replay: Replay) {
  const { cardId, token, choice } = input;
  if (
    !db.ascendingTodoPriority ||
    typeof cardId !== 'string' ||
    !cardId ||
    typeof token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(token) ||
    (choice !== 'discard' && choice !== 'keep')
  )
    throw changed();
  return db.transaction(() => {
    const decisionKey = `clearRatingDecision:${token}` as const;
    const settled = db.getSetting(decisionKey) as { cardId: string; clearId: string; choice: string } | null;
    if (settled) {
      if (settled.cardId === cardId && settled.clearId === localClearId(db, cardId) && settled.choice === choice)
        return;
      throw changed();
    }
    const entries = groups(db, cardId).get(cardId);
    if (!entries) throw changed();
    const current = plan(db, cardId, entries);
    const { clearId, facts } = current;
    if (!clearId || !current.free || token !== current.token) throw changed();
    const receipt = { cardId, clearId, choice };
    applyFacts(db, receipt, entries, facts, replay, false);
    if (localClearId(db, cardId) !== clearId) throw changed();
    for (const row of entries) {
      if (!erasePendingRating(db, row.key, row.value)) throw changed();
    }
    if (!insertClearDecision(db, decisionKey, receipt)) throw changed();
    if (entries.every(row => row.evidence.clearId === clearId)) {
      const digest = batchDigest(cardId, clearId, entries);
      if (db.getSetting('clearRatingDispute:' + digest)) throw changed();
      const proof = { ...receipt, digest, count: entries.length };
      if (!insertClearDecision(db, `clearRatingExchange:${digest}`, proof)) throw changed();
    }
  });
}

function applyFacts(
  db: Repository,
  receipt: { cardId: string; clearId: string; choice: Choice['choice'] },
  entries: Entry[],
  facts: Rating[] | null,
  replay: Replay,
  retired: boolean,
) {
  const { cardId, choice } = receipt;
  for (const row of entries) {
    const id = row.evidence.fact.eventId;
    if (!retired && choice === 'discard' && !retireDiscardedRating(db, id)) throw changed();
    if (!insertClearDecision(db, `clearRatingResolved:${id}`, receipt)) throw changed();
  }
  if (choice === 'keep') {
    if (!facts) throw Error(t('无法安全保留这些评价，请核对复习历史。'));
    replay(db, cardId, facts);
    const rows = replayedRatings(db, cardId);
    if (
      rows.length !== facts.length ||
      rows.some(
        (r, i) =>
          r.eventId !== facts[i].eventId || r.rating !== facts[i].rating || r.at !== facts[i].at || r.undone !== null,
      )
    )
      throw changed();
  }
}

/** 旧基线一端仅能使用清除事务中已退役、但尚未裁决的同卡原始评分。 */
export function resolveRetiredRatings(
  db: Repository,
  proof: { cardId: string; clearId: string; digest: string; count: number; choice: Choice['choice'] },
  evidence: readonly unknown[],
  replay: Replay,
) {
  const { cardId, clearId, digest, count, choice } = proof;
  if (
    !db.ascendingTodoPriority ||
    localClearId(db, cardId) !== clearId ||
    !clearReviewBase(db, cardId, clearId) ||
    !count ||
    evidence.length !== count ||
    clearEvidenceDigest(cardId, clearId, evidence) !== digest ||
    groups(db, cardId).size ||
    (choice !== 'keep' && choice !== 'discard')
  )
    throw changed();
  const ids = new Set<string>();
  const entries = evidence.map(raw => {
    const record = raw as Evidence;
    const fact = record?.fact;
    if (
      record?.clearId !== clearId ||
      fact?.cardId !== cardId ||
      typeof fact.eventId !== 'string' ||
      !eventPattern.test(fact.eventId) ||
      ids.has(fact.eventId) ||
      !knownClearedReview(db, cardId, fact.eventId) ||
      db.getSetting('clearRatingResolved:' + fact.eventId)
    )
      throw changed();
    ids.add(fact.eventId);
    return { key: `clearRatingPending:${fact.eventId}` as const, value: JSON.stringify(raw), evidence: record };
  });
  const facts = ordered(db, cardId, clearId, entries);
  if (!facts) throw changed();
  applyFacts(db, { cardId, clearId, choice }, entries, facts, replay, true);
  if (localClearId(db, cardId) !== clearId || !insertClearDecision(db, `clearRatingExchange:${digest}`, proof))
    throw changed();
}
