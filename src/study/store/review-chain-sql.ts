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

type Event = { algorithm: string; rating: number; id: string; at: number; prior: string; next: string };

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

const historySql = `SELECT node_id AS id,reviewed_at AS at,before_state AS prior,after_state AS next,rating,algorithm_version AS algorithm
    FROM review_log WHERE node_id IN (SELECT value FROM json_each(?)) AND undone_at IS NULL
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
  for (const row of rows) {
    const current = expected.get(row.id);
    if (!current) continue;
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
