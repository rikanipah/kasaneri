/** 从当前复习状态倒查重置后的有效评价，重置前的记录仍保留在普通统计中。 */
import { knownReviewAlgorithm, memoryTime, validLearnedMemory } from '../../core/memory-gap';
import type { StatementSync } from 'node:sqlite';
import type { reviewDeckScope } from './deck-scope';

type Snapshot = {
  reps: number;
  state: number;
  stability: number;
  difficulty: number;
  lastReviewAt: string | number | null;
};

type Event = {
  imported: string | null;
  raw: string | null;
  algorithm: string;
  rating: number;
  id: string;
  at: number;
  prior: string;
  next: string;
};

function snapshot(raw: string): Snapshot | null {
  try {
    const value = JSON.parse(raw) as Snapshot;
    return Number.isSafeInteger(value?.reps) && value.reps >= 0 ? value : null;
  } catch {
    return null;
  }
}

function time(value: Snapshot): number {
  return memoryTime(value.lastReviewAt);
}

/** 到期日会随重排而变化，只比对评价产生的记忆状态。 */
function predecessor(expected: Snapshot, row: Event): Snapshot | null {
  if (!knownReviewAlgorithm(row.algorithm) || ![1, 2, 3, 4].includes(row.rating)) return null;
  const next = snapshot(row.next);
  if (
    !next ||
    next.reps !== expected.reps ||
    time(next) !== row.at ||
    time(expected) !== row.at ||
    next.state !== expected.state ||
    next.stability !== expected.stability ||
    next.difficulty !== expected.difficulty ||
    !validLearnedMemory(next)
  )
    return null;
  const prior = snapshot(row.prior);
  if (!prior || prior.reps !== next.reps - 1) return null;
  if (!prior.reps) return prior.lastReviewAt == null && prior.state === 0 ? prior : null;
  return time(prior) <= row.at ? prior : null;
}

// Anki 历史没有逐次记忆快照。仅核对原始评分凭据，不构造中间稳定度和难度。
type ImportChain = { source: string; card: number; at: number; remaining: number };
function importedReview(expected: Snapshot, row: Event, chain?: ImportChain): ImportChain | null {
  if (!row.imported || !row.raw || row.prior !== 'null' || row.next !== 'null' || !validLearnedMemory(expected))
    return null;
  try {
    const { sourceKey, anki, shortTermRepeat } = JSON.parse(row.imported);
    const raw = JSON.parse(row.raw);
    if (
      typeof sourceKey !== 'string' ||
      !sourceKey.trim() ||
      shortTermRepeat ||
      !Number.isSafeInteger(anki.cid) ||
      anki.cid <= 0 ||
      anki.id !== row.at ||
      anki.ease !== row.rating ||
      ![1, 2, 3, 4].includes(row.rating) ||
      ![0, 1, 2, 3].includes(anki.type) ||
      (anki.type === 3 && !(Number.isFinite(anki.factor) && anki.factor > 0)) ||
      !['cid', 'id', 'ease', 'type', 'factor', 'ivl', 'lastIvl'].every(key => raw[key] === anki[key])
    )
      return null;
    if (chain) {
      if (chain.source !== sourceKey || chain.card !== anki.cid || chain.at <= row.at) return null;
    } else {
      const last = time(expected);
      if (last !== row.at && last !== Math.floor(row.at / 1000) * 1000) return null;
    }
    return { source: sourceKey, card: anki.cid, at: row.at, remaining: (chain?.remaining ?? expected.reps) - 1 };
  } catch {
    return null;
  }
}

const historySql = `SELECT node_id AS id,reviewed_at AS at,before_state AS prior,after_state AS next,rating,algorithm_version AS algorithm,
    CASE WHEN algorithm_version='anki:historical' THEN details END AS imported,
    CASE WHEN algorithm_version='anki:historical' AND json_valid(details) THEN (
      SELECT a.raw FROM anki_review_log a WHERE a.source_key=json_extract(l.details,'$.sourceKey')
        AND a.review_id=CAST(l.reviewed_at AS TEXT) AND a.node_id=l.node_id AND a.reviewed_at=l.reviewed_at
        AND a.card_id=CAST(json_extract(l.details,'$.anki.cid') AS TEXT)
    ) END AS raw
    FROM review_log l WHERE node_id IN (SELECT value FROM json_each(?)) AND undone_at IS NULL
    ORDER BY node_id DESC,reviewed_at DESC,rowid DESC`;
export function verifiedReviewIds(
  repository: { readonly query: (sql: typeof historySql) => Pick<StatementSync, 'iterate'> },
  cards: { id: string; state: string; stage: number }[],
): Set<string> {
  const expected = new Map<string, Snapshot>();
  const verified = new Set<string>();
  for (const card of cards) {
    const current = snapshot(card.state);
    if (current?.reps && current.state === card.stage && validLearnedMemory(current)) expected.set(card.id, current);
  }
  if (!expected.size) return verified;
  // 同一毫秒按写入顺序回溯，事件 ID 的字典序不代表发生顺序。
  const rows = repository.query(historySql).iterate(JSON.stringify([...expected.keys()])) as Iterable<Event>;
  const imported = new Map<string, ImportChain>();
  for (const row of rows) {
    const current = expected.get(row.id);
    if (!current) continue;
    if (row.algorithm === 'anki:historical' || imported.has(row.id)) {
      const chain = importedReview(current, row, imported.get(row.id));
      if (chain?.remaining) imported.set(row.id, chain);
      else {
        expected.delete(row.id);
        if (chain) verified.add(row.id);
        if (!expected.size) break;
      }
      continue;
    }
    const prior = predecessor(current, row);
    if (prior?.reps) expected.set(row.id, prior);
    else {
      expected.delete(row.id);
      if (prior) verified.add(row.id);
      if (!expected.size) break;
    }
  }
  return verified;
}

export type ReviewCardRescheduleRow = {
  historyComplete: boolean;
  eligible: number;
  stage: number;
  algorithm_version: string;
  id: string;
  state: string;
  due_at: number;
  deckId: string;
};

/** 均衡会读取本批已写回的负载，按稳定卡号分批，避免不同库的物理行序改变落日。 */
type ScopeFilter = ReturnType<typeof reviewDeckScope>['filter'];
const pageSql = (filter: ScopeFilter) =>
  `SELECT r.node_id AS id,r.stage,r.eligible,r.algorithm_version,r.state,r.due_at,r.review_deck_id AS deckId
    FROM review_cards k CROSS JOIN review_cards r ON r.node_id=k.node_id
    CROSS JOIN nodes n ON n.id=r.node_id
    WHERE k.node_id>? AND n.kind='cloze' AND n.deleted_at IS NULL AND r.enabled=1 AND r.stage=2 ${filter}
    ORDER BY k.node_id LIMIT 128` as const;
export function* listReviewCardsForReschedule(
  repository: Parameters<typeof verifiedReviewIds>[0] & {
    readonly query: (sql: ReturnType<typeof pageSql>) => Pick<StatementSync, 'all'>;
  },
  filter: ScopeFilter,
  args: readonly string[],
): Iterable<ReviewCardRescheduleRow> {
  // 主键索引顺序扫描，按键取详情，避免每页按阶段过滤后重新排序剩余卡。
  const query = repository.query(pageSql(filter));
  let cursor = '';
  while (true) {
    const cards = query.all(cursor, ...args) as Omit<ReviewCardRescheduleRow, 'historyComplete'>[];
    if (!cards.length) break;
    const verified = verifiedReviewIds(repository, cards);
    for (const card of cards) yield { ...card, historyComplete: verified.has(card.id) };
    cursor = cards[cards.length - 1]!.id;
    if (cards.length < 128) break;
  }
}
