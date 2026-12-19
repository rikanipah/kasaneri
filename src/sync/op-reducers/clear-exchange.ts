/** 同一清除周期的离线评价裁决。先归并整包选择，再按完整证据重验，避免先到者覆盖反选。 */
import { createHash } from 'node:crypto';
import type { Repository } from '../../core/model';
import { t } from '../../core/i18n';
import { insertClearDecision, localClearId, readClearExchange, removeClearWaiting } from '../store';
import { pendingClearProofs, resolveClearRatings, resolveRetiredRatings } from './clear-resolution';

type Decision = {
  cardId: string;
  clearId: string;
  digest: string;
  count: number;
  choice: 'keep' | 'discard';
};
type Replay = Parameters<typeof resolveClearRatings>[2];
const invalid = () => Error(t('同步数据无效。'));

function decision(raw: unknown): Decision {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalid();
  const { cardId, clearId, digest, count, choice } = raw as Decision;
  if (
    typeof cardId !== 'string' ||
    !cardId.trim() ||
    cardId.length > 512 ||
    typeof clearId !== 'string' ||
    !/^clear:[\da-f-]{36}$/i.test(clearId) ||
    typeof digest !== 'string' ||
    !/^[0-9a-f]{64}$/.test(digest) ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    (choice !== 'keep' && choice !== 'discard') ||
    Object.keys(raw).length !== 5
  )
    throw invalid();
  return { cardId, clearId, digest, count, choice };
}

function identity(item: Decision) {
  return createHash('sha256')
    .update(JSON.stringify([item.cardId, item.clearId, item.digest, item.count]))
    .digest('hex');
}

function waitingKey(item: Decision) {
  return `clearRatingWaiting:${identity(item)}:${item.choice}` as const;
}

export function collectClearDecisions(
  db: Readonly<Pick<Repository, 'ascendingTodoPriority'>> &
    Parameters<typeof readClearExchange>[0] &
    Parameters<typeof localClearId>[0],
): Decision[] {
  if (!db.ascendingTodoPriority) return [];
  const result: Decision[] = [];
  for (const row of readClearExchange(db, 'clearRatingExchange:')) {
    const item = decision(JSON.parse(row.value));
    if (row.key !== 'clearRatingExchange:' + item.digest) throw invalid();
    if (localClearId(db, item.cardId) === item.clearId) result.push(item);
  }
  return result;
}

function incomingBatches(db: Parameters<typeof readClearExchange>[0], input: Decision[]) {
  const batches = new Map<string, Map<Decision['choice'], Decision>>();
  const append = (item: Decision) => {
    const key = identity(item);
    const batch = batches.get(key) ?? new Map<Decision['choice'], Decision>();
    batch.set(item.choice, item);
    batches.set(key, batch);
  };
  for (const row of readClearExchange(db, 'clearRatingWaiting:')) {
    const item = decision(JSON.parse(row.value));
    if (row.key !== waitingKey(item)) throw invalid();
    append(item);
  }
  for (const item of input) append(item);
  return batches;
}

/** 上层只可用无反选的待补凭据做旧基线核对；该列表不能单独作为清除授权。 */
export function pendingClearDecisions(
  db: Readonly<Pick<Repository, 'ascendingTodoPriority'>> &
    Parameters<typeof readClearExchange>[0] & {
      getSetting(key: `clearRatingDispute:${string}` | `clearRatingExchange:${string}`): unknown;
    },
): Decision[] {
  if (!db.ascendingTodoPriority) return [];
  const result: Decision[] = [];
  for (const batch of incomingBatches(db, []).values()) {
    if (batch.size !== 1) continue;
    const [item] = batch.values();
    if (!db.getSetting(`clearRatingDispute:${item.digest}`) && !db.getSetting(`clearRatingExchange:${item.digest}`))
      result.push(item);
  }
  return result;
}

export function applyClearDecisions(db: Repository, items: unknown, replay: Replay) {
  const result = { applied: 0, disputed: 0, deferred: 0 };
  if (!db.ascendingTodoPriority) return result;
  if (!Array.isArray(items)) throw invalid();
  return db.transaction(() => {
    const batches = incomingBatches(db, Array.from(items, decision));
    let proofs: ReturnType<typeof pendingClearProofs> | undefined;
    for (const [key, batch] of batches) {
      const [item] = batch.values();
      const { cardId, clearId, digest, count, choice } = item;
      const settled = db.getSetting('clearRatingExchange:' + digest);
      const known = settled ? decision(settled) : null;
      if (known && identity(known) !== key) throw invalid();
      const disputeKey = `clearRatingDispute:${digest}` as const;
      const conflict = db.getSetting(disputeKey);
      if (conflict || batch.size > 1 || (known && known.choice !== choice)) {
        if (
          !conflict &&
          !insertClearDecision(db, disputeKey, { cardId, clearId, digest, count, choices: ['keep', 'discard'] })
        )
          throw invalid();
        result.disputed++;
      } else if (!known) {
        const current = localClearId(db, cardId);
        const proof = current === clearId ? (proofs ??= pendingClearProofs(db)).get(digest) : undefined;
        if (!proof || proof.count !== count || (choice === 'keep' && !proof.canKeep)) {
          const wait = waitingKey(item);
          if (!db.getSetting(wait) && !insertClearDecision(db, wait, item)) throw invalid();
          result.deferred++;
          continue;
        }
        resolveClearRatings(db, { cardId, token: proof.token, choice }, replay);
        result.applied++;
      }
      for (const entry of batch.values()) {
        const wait = waitingKey(entry);
        if (db.getSetting(wait) && !removeClearWaiting(db, wait)) throw invalid();
      }
    }
    return result;
  });
}

/** 调用方已在同一事务中验证旧基线并写入清除标记。校验失败必须回滚整个外层事务。 */
export function settleMatchedDecision(db: Repository, raw: unknown, evidence: readonly unknown[], replay: Replay) {
  const item = decision(raw);
  const wait = waitingKey(item);
  const other = waitingKey({ ...item, choice: item.choice === 'keep' ? 'discard' : 'keep' });
  const staged = db.getSetting(wait);
  if (
    !staged ||
    waitingKey(decision(staged)) !== wait ||
    db.getSetting(other) ||
    db.getSetting(`clearRatingDispute:${item.digest}`) ||
    db.getSetting(`clearRatingExchange:${item.digest}`)
  )
    throw invalid();
  resolveRetiredRatings(db, item, evidence, replay);
  if (!removeClearWaiting(db, wait)) throw invalid();
}
