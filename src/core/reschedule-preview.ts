/** 按实际到期学习日汇总候选计划，不读写牌组、排程或系统时钟。 */
import { dayStartMs } from './study-day';

type SkipReason = 'history-gap' | 'missing-fast' | 'invalid-state' | 'invalid-interval';

export type ReschedulePreviewRow = Readonly<
  { id: string; deckId: string } & (
    | { kind: 'planned'; beforeDueAt: number; afterDueAt: number }
    | { kind: 'skipped'; reason: SkipReason }
  )
>;

function emptyCounts() {
  const reasons: Record<SkipReason, number> = {
    'history-gap': 0,
    'missing-fast': 0,
    'invalid-state': 0,
    'invalid-interval': 0,
  };
  return { participating: 0, earlier: 0, later: 0, unchanged: 0, newlyDue: 0, skipped: 0, reasons };
}

type Counts = ReturnType<typeof emptyCounts>;

/** 每张卡只属于最终所在牌组。可显式传入空组，父组不会重复累计子组。 */
export function summarizeReschedulePreview(
  rows: Iterable<ReschedulePreviewRow>,
  now: number,
  dayStartHour: number,
  includedDeckIds: readonly string[] = [],
) {
  if (!Array.isArray(includedDeckIds)) throw TypeError('includedDeckIds');
  // 即使为空，这些容器的元素也不可能是计划行。保留生成器和其他合法迭代器。
  const container = Object.prototype.toString.call(rows);
  if (
    rows == null ||
    typeof rows[Symbol.iterator] !== 'function' ||
    ArrayBuffer.isView(rows) ||
    container === '[object Map]' ||
    container === '[object String]'
  )
    throw TypeError('rows');
  if (!Number.isInteger(dayStartHour) || dayStartHour < 0 || dayStartHour > 23) throw RangeError('dayStartHour');
  function day(ms: number) {
    if (!Number.isSafeInteger(ms)) throw RangeError('timestamp');
    const start = dayStartMs(ms, dayStartHour);
    if (!Number.isFinite(start)) throw RangeError('timestamp');
    return start;
  }
  const today = day(now);
  const total = emptyCounts();
  const seen = new Set<string>();
  const decks = new Map<string, Counts>();
  function group(id: string) {
    if (typeof id !== 'string' || !id.trim()) throw TypeError('deckId');
    let counts = decks.get(id);
    if (!counts) {
      counts = emptyCounts();
      decks.set(id, counts);
    }
    return counts;
  }
  for (const id of includedDeckIds) group(id);
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw TypeError('row');
    if (typeof row.id !== 'string' || !row.id.trim() || seen.has(row.id)) throw TypeError('cardId');
    seen.add(row.id);
    const counts = group(row.deckId);
    if (row.kind === 'skipped') {
      const reason = row.reason;
      if (typeof reason !== 'string' || !Object.hasOwn(counts.reasons, reason)) throw TypeError('reason');
      counts.skipped++;
      total.skipped++;
      counts.reasons[reason]++;
      total.reasons[reason]++;
      continue;
    }
    if (row.kind !== 'planned' || Object.hasOwn(row, 'reason')) throw TypeError('kind');
    const before = day(row.beforeDueAt);
    const after = day(row.afterDueAt);
    const direction = before < after ? 'later' : before > after ? 'earlier' : 'unchanged';
    total.participating++;
    counts.participating++;
    total[direction]++;
    counts[direction]++;
    if (before > today && after <= today) {
      total.newlyDue++;
      counts.newlyDue++;
    }
  }
  return {
    deckCount: decks.size,
    total,
    decks: Array.from(decks.keys())
      .sort()
      .map(deckId => ({ deckId, ...decks.get(deckId)! })),
  };
}
