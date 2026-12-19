/** 构造 FSRS 训练 CSV 输入，并应用 Anki 历史分段与截止边界。 */
import { studyHistoryCutoff } from '../../core/study-day';
import type { ReviewSettings } from '../../core/settings';
import type { TrainingReader } from '../store';
import { inReviewDeck, queryOptimizationRows, reviewHistoryFrom, trainingHistory } from '../store';

export type OptimizationInput = {
  folderId: string | null;
  includeDescendants?: boolean;
  modelVersion: 'FSRS-6' | 'FSRS-7';
  enableShortTerm: boolean;
  currentWeights: number[] | null;
  evaluate?: boolean;
  comparisonProfile?: ReviewSettings | null;
  timezone?: string | number;
  nextDayStartsAt?: number;
  maxRows?: number;
  ignoreRevlogsBefore?: string | number | null;
};

/** 训练与断点复核共享筛选、排序、临时编号和输入值归一化，复核无需加载训练组件。 */
export function trainingInput(repository: TrainingReader, input: OptimizationInput) {
  const tz = input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    startAt = input.nextDayStartsAt ?? 4;

  const limit = input.maxRows === undefined ? -1 : Math.max(8, Math.floor(Number(input.maxRows) || 8));

  const conditions = [trainingHistory],
    args: (string | number)[] = [];
  if (input.folderId) {
    conditions.push(input.includeDescendants === false ? 'r.review_deck_id=?' : inReviewDeck);
    args.push(String(input.folderId));
  }
  const cutoffMs = studyHistoryCutoff(input.ignoreRevlogsBefore, startAt, input.timezone);
  if (cutoffMs > 0) {
    conditions.push('l.reviewed_at>=?');
    args.push(cutoffMs);
  }
  const rows = queryOptimizationRows(repository, reviewHistoryFrom, conditions, args, limit);

  const stateOf = (row: { before_state: string }, type: unknown): number => {
    if (type === 0) return 1;
    if (type === 1 || type === 3) return 2;
    if (type === 2) return 3;
    try {
      const state = JSON.parse(String(row.before_state || 'null'))?.state;
      if (typeof state === 'number' && state >= 0 && state <= 3) return state;
      if (typeof state === 'string') {
        const at = ['New', 'Learning', 'Review', 'Relearning'].indexOf(state);
        if (at >= 0) return at;
      }
    } catch {}
    return 2;
  };
  type TrainingContext = { segmentStart: number | null };
  const readContext = (details: { training?: unknown } | undefined): TrainingContext | undefined => {
    const value = details?.training;
    if (!value || typeof value !== 'object' || Array.isArray(value) || !('segmentStart' in value)) return undefined;
    const start = (value as { segmentStart?: unknown }).segmentStart;
    if (start === null) return { segmentStart: null };
    if (typeof start === 'number' && Number.isFinite(start) && start > 0) return { segmentStart: Math.trunc(start) };
    return undefined;
  };
  type Entry = {
    nodeId: string;
    time: number;
    rating: number;
    state: number;
    duration: number;
    anki: boolean;
  };
  const entries: Entry[] = [];
  const contexts = new Map<string, TrainingContext>();
  let reviewCount = 0;
  // SQL 仍从新到旧取相同一批事件；以各卡最早的有效事件确定临时编号。
  for (const row of rows) {
    reviewCount++;
    const id = String(row.node_id),
      rating = Number(row.rating),
      time = Number(row.reviewed_at);
    let details: { anki?: { type?: unknown; time?: unknown }; training?: unknown; durationMs?: unknown } | undefined;
    try {
      details = JSON.parse(String(row.details || '{}'));
    } catch {}
    const context = readContext(details);
    if (context && !contexts.has(id)) contexts.set(id, context);
    const ankiTime = details?.anki?.time;
    const duration = typeof ankiTime === 'number' && ankiTime > 0 ? ankiTime : details?.durationMs;
    const durationMs =
      typeof duration === 'number' && duration > 0 && duration <= 2147483647 ? Math.round(duration) : 0;
    entries.push({
      nodeId: id,
      time,
      rating,
      state: stateOf(row, details?.anki?.type),
      duration: durationMs,
      anki: !!details?.anki,
    });
  }
  const included = entries.filter(entry => {
    if (!entry.anki) return true;
    const context = contexts.get(entry.nodeId);
    if (!context) return true;
    if (context.segmentStart === null) return false;
    if (cutoffMs > 0 && context.segmentStart < cutoffMs) return false;
    return entry.time >= context.segmentStart;
  });
  const lines = ['card_id,review_time,review_rating,review_state,review_duration'];
  const cards = new Map<string, { id: number; firstRow: number }>();
  for (const entry of included) {
    let card = cards.get(entry.nodeId);
    if (!card) {
      card = { id: cards.size + 1, firstRow: lines.length };
      cards.set(entry.nodeId, card);
    }
    card.firstRow = lines.length;
    const time = entry.anki && contexts.has(entry.nodeId) ? Math.max(1, entry.time - 1000) : entry.time;
    lines.push(`${card.id},${time},${entry.rating},${entry.state},${entry.duration}`);
  }
  // 原始 ID 不进 CSV。按事件次序编号，也不会因某张旧卡刚复习过就把所有组改号。
  const csvId: string[] = [];
  const firstReviewed = Array.from(cards.values()).sort((a, b) => b.firstRow - a.firstRow);
  for (const [index, card] of firstReviewed.entries()) csvId[card.id] = String(index + 1).padStart(16, '0');
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i],
      comma = line.indexOf(',');
    lines[i] = csvId[Number(line.slice(0, comma))] + line.slice(comma);
  }

  return { lines, cardCount: cards.size, reviewCount, startAt, tz, cutoffMs };
}
