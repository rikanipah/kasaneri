/** 阅读点逐卡交换。每点独立核对前驱，收到分叉保留全部分支，等待裁决。 */
import { cardDocuments } from '../../core/attachment-document';
import { t } from '../../core/i18n';
import type { CardContent, Material, Repository } from '../../core/model';
import {
  checkPoint as check,
  historyKey,
  type PointEvent,
  pointEvidence,
  pointKey,
  sha,
} from '../../core/reading-point-evidence';
import { callRustDomain } from '../../core/rust-core';
import { hasPendingNode } from '../store';

export type { PointEvent };
export { pointEvidence };

type Ledger = { events: PointEvent[]; shown: string[]; document: string | null };
type Confirmation = { revision: number; raw: unknown };
type PointNode = Pick<Material, 'kind' | 'revision' | 'content' | 'answer' | 'documents'>;

type PointKey = ReturnType<typeof pointKey>;
type HistoryKey = ReturnType<typeof historyKey>;
type PointReader = {
  getSetting(key: PointKey | HistoryKey): unknown;
  getNode(id: string): Readonly<Pick<Material, 'kind' | 'revision' | 'content' | 'answer' | 'documents'>> | null;
};
type LedgerWriter = PointReader & { setSetting(key: HistoryKey, value: Ledger): void };
type PointWriter = { setSetting(key: PointKey, value: unknown): void };
type PointStore = LedgerWriter & PointWriter & Pick<Repository, 'transaction'>;
type PointTransfer = Parameters<typeof hasPendingNode>[0] & Pick<Repository, 'transaction'>;

type ExchangePlan = {
  applied: string[];
  deferred: string[];
  conflicts: PointEvent[][];
  events: PointEvent[];
  needsDocumentCheck: boolean;
  points: { value: unknown } | null;
  ledger: Ledger | null;
};
type EditPlan = { planned: false } | { planned: true; value: unknown; history: Ledger };

function pointPlan<T>(op: string, args: object): T {
  try {
    return callRustDomain<T>(op, args);
  } catch (error) {
    if (error instanceof Error) {
      if (error.message.endsWith('point-history-limit'))
        throw Error(t('阅读点同步历史超过限制，未保存此次修改。请保留当前窗口并先备份资料。'));
      if (error.message.endsWith('point-invalid')) throw Error(t('阅读点数据或版本无效，已保留原值。'));
    }
    throw error;
  }
}

function exchangeNode(node: PointNode | null) {
  if (!node) return null;
  return {
    kind: node.kind,
    revision: node.revision,
    content: node.content,
    answer: node.answer,
    documents: node.documents
      ? { contentText: node.documents.content.text, answerText: node.documents.answer.text }
      : null,
  };
}

function exchange(
  db: LedgerWriter,
  id: string,
  incoming: unknown,
  confirmation?: Confirmation,
  applyTo?: PointWriter,
  protectedCard = false,
  awaitingContent = false,
) {
  const prior = db.getSetting(historyKey(id)) as Ledger | null;
  const node = db.getNode(id);
  const raw = db.getSetting(pointKey(id));
  const plan = pointPlan<ExchangePlan>('planPointExchange', {
    cardId: id,
    incoming,
    prior: prior ?? null,
    node: exchangeNode(node),
    raw: raw ?? null,
    confirmation: confirmation ? { revision: confirmation.revision, raw: confirmation.raw ?? null } : null,
    apply: Boolean(applyTo),
    protectedCard,
    awaitingContent,
  });
  if (plan.points && applyTo) applyTo.setSetting(pointKey(id), plan.points.value);
  if (plan.ledger) db.setSetting(historyKey(id), plan.ledger);
  return {
    applied: plan.applied,
    deferred: plan.deferred,
    conflicts: plan.conflicts,
    events: plan.events,
    needsDocumentCheck: plan.needsDocumentCheck,
  };
}

export function exchangeReadingPoints(
  db: PointStore & PointTransfer,
  id: string,
  incoming: unknown = [],
  protectedCard = false,
) {
  return db.transaction(() => exchange(db, id, incoming, undefined, db, protectedCard, hasPendingNode(db, id)));
}

/** 只登记已保存的本机点。导出不能在背后应用等待中的远端改动。 */
export function exportReadingPointEvents(db: LedgerWriter & PointTransfer, id: string, protectedCard: boolean) {
  return db.transaction(
    () => exchange(db, id, [], undefined, undefined, protectedCard || hasPendingNode(db, id)).events,
  );
}

/** 普通编辑导致旧坐标失效时，只有同一点唯一后继链才能证明移位或删除。 */
export function planPointEdit(db: LedgerWriter & PointWriter, id: string, target: CardContent): false | (() => void) {
  const node = db.getNode(id);
  const history = db.getSetting(historyKey(id)) as Ledger | null;
  const raw = db.getSetting(pointKey(id));
  const source = node ? cardDocuments(node.content, node.answer, node.documents) : null;
  const destination = cardDocuments(target.content, target.answer);
  const plan = pointPlan<EditPlan>('planPointEdit', {
    node: exchangeNode(node),
    history: history ?? null,
    raw: raw ?? null,
    target: { kind: target.kind, content: target.content, answer: target.answer },
    source,
    destination,
  });
  if (!plan.planned) return false;
  const value = plan.value;
  const nextHistory = plan.history;
  return () => {
    db.setSetting(pointKey(id), value);
    db.setSetting(historyKey(id), nextHistory);
  };
}

/** 原改型已记录前态。撤销先由原业务检查卡片版本、清除代次及点位摘要，再记录其结果。 */
export function withReadingPointUndo<T>(
  db: LedgerWriter & Pick<Repository, 'transaction'>,
  id: string,
  undo: () => T,
): T {
  return db.transaction(() => {
    const result = undo();
    const raw = db.getSetting(pointKey(id));
    if (raw != null || db.getSetting(historyKey(id))) {
      const node = db.getNode(id);
      check(node);
      exchange(db, id, [], { revision: node.revision, raw });
    }
    return result;
  });
}

/** 保存前后只记录本机变化。禁止在用户写入中顺带应用未确认的远端事件。 */
export function withReadingPointSave<T>(
  db: PointStore,
  id: string,
  write: () => T,
  patch?: unknown,
  cardRevision?: number,
): T {
  return db.transaction(() => {
    const key = pointKey(id);
    const before = db.getSetting(key);
    const prior = db.getSetting(historyKey(id));
    if (patch === undefined && before == null && !prior) return write();
    const node = db.getNode(id);
    check(node && node.kind !== 'folder');
    const update = patch as { revision?: number; before?: unknown; value?: unknown; preserve?: boolean } | undefined;
    if (patch !== undefined) {
      check(update && typeof update === 'object' && (update.preserve === true || Array.isArray(update.value)));
      // 旧端未带基线时仅接受首次添加，绝不能盲写已有列表或覆盖墓碑。
      const first = update.revision === undefined && update.before === undefined && before == null && !prior;
      if (!first) {
        check(update.before !== undefined && sha(before) === sha(update.before));
        // 只有正文和阅读点共同基于同一旧修订时才提示卡片冲突。单独的阅读点错误仍按原规则拦截。
        if (cardRevision !== undefined && update.revision === cardRevision && cardRevision !== node.revision)
          throw Error(t('这篇卡片已在其他位置修改。当前编辑仍在窗口里，请复制内容后重新打开。'));
        check(update.revision === node.revision);
      }
    }
    if (update?.preserve === true && before == null && !prior) return write();
    const captured = exchange(db, id, []);
    check(!captured.needsDocumentCheck);
    const result = write();
    if (update && update.preserve !== true) {
      const replacement =
        before && typeof before === 'object' && !Array.isArray(before)
          ? { ...before, points: update.value }
          : update.value;
      check(JSON.stringify(replacement).length <= 65536);
      db.setSetting(key, replacement);
    }
    const current = db.getNode(id);
    check(current);
    exchange(db, id, [], { revision: current.revision, raw: db.getSetting(key) });
    return result;
  });
}
