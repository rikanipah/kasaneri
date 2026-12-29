/** 将复习事实和对应的增量事件一同写入目标事务，按卡片顺序流式读取新旧历史库。 */
import { createHash } from 'node:crypto';
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import type { TransferLookup } from './relation-transfer';
import { remapSource } from './anki-transfer';
import { t } from '../../core/i18n';

type IdMap = ReadonlyMap<string, string>;
type CardState = { cardId?: unknown; state?: unknown; dueAt?: unknown };
type Identity = CardState & {
  deckId?: unknown;
  revlog?: CardState & { rating?: unknown };
  anki?: unknown;
  source?: unknown;
  parentEventId?: unknown;
};

export function requireId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) throw Error(t('资料库文件结构损坏。'));
  return value;
}

/** 容器隔离不同导入；复习、学习操作及撤销引用共享一个确定性映射，不留全量事件表。 */
export function mergedEventId(containerId: string, eventId: string): string {
  const key = JSON.stringify(['kasaneri:transfer:event', requireId(containerId), requireId(eventId)]);
  return 'ml_' + createHash('sha256').update(key).digest('hex').slice(0, 32);
}

function knownState(state: CardState | undefined): state is CardState {
  return typeof state?.state === 'number' && typeof state.dueAt === 'string';
}

function identity(raw: string, version: string): Identity | undefined {
  if (!/^ts-fsrs\/6\.0\.0:FSRS-[67]$/.test(version)) return;
  try {
    const parsed: Identity | null = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return;
  }
}

/** 只改当前排程中指向源卡的标识，旧算法与未知内容保持原样。 */
export function mergedReviewState(raw: string, version: string, original: string, mapped: string): string {
  const state = identity(raw, version);
  if (!knownState(state) || state.cardId !== original || 'anki' in state) return raw;
  state.cardId = mapped;
  return JSON.stringify(state);
}

type Merge = { nodes: TransferLookup; decks: TransferLookup; containerId: string; aliases: IdMap };

function mergedDetails(raw: string, version: string, original: string, mapped: string, merge: Merge): string {
  if (version === 'anki:historical') return remapSource(raw, merge.aliases, 'review');
  const details = identity(raw, version);
  if (!details || 'anki' in details || !knownState(details.revlog) || typeof details.revlog.rating !== 'number')
    return raw;
  const deck = typeof details.deckId === 'string' ? merge.decks.get(details.deckId) : undefined;
  const revlog = details.revlog;
  const parent = details.source === 'selected_child_again' ? details.parentEventId : undefined;
  if (!deck && revlog.cardId !== original && typeof parent !== 'string') return raw;
  if (typeof parent === 'string') details.parentEventId = mergedEventId(merge.containerId, parent);
  if (deck) details.deckId = deck;
  if (revlog.cardId === original) revlog.cardId = mapped;
  return JSON.stringify(details);
}

type Transfer = { selectedIds: string } | Merge;

// 目标库触发器会从原始排程与评价内容重建指标；旧库没有派生指标列。
const fields = 'node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at';
const addReview =
  `INSERT INTO hist.review_log(event_id,${fields}) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING` as const;
type ReviewTarget = {
  query(sql: typeof addReview): Pick<StatementSync, 'run'>;
  readonly sync: { appendSyncOp(kind: 'review', eventId: string): void };
};

export function reviewLogWriter(target: ReviewTarget, transfer: Transfer) {
  const insert = target.query(addReview);
  const merge = 'nodes' in transfer ? transfer : undefined;
  return (row: Record<string, SQLOutputValue>): number => {
    const original = String(row.node_id);
    const mapped = merge ? merge.nodes.get(original) : original;
    if (!mapped || mapped === merge?.containerId) return 0;
    const sourceId = requireId(row.event_id);
    const event = merge ? mergedEventId(merge.containerId, sourceId) : sourceId;
    const version = String(row.algorithm_version);
    const result = insert.run(
      event,
      mapped,
      row.reviewed_at,
      row.rating,
      row.algorithm_version,
      merge ? mergedReviewState(String(row.before_state), version, original, mapped) : row.before_state,
      merge ? mergedReviewState(String(row.after_state), version, original, mapped) : row.after_state,
      merge ? mergedDetails(String(row.details), version, original, mapped, merge) : row.details,
      row.undone_at,
    );
    if (!result.changes) return 0;
    target.sync.appendSyncOp('review', event);
    return 1;
  };
}
