/** 远端只提供正文。本机阅读点只在可证明坐标对应时移动，不能用对端点集覆盖。 */
import { cardDocuments } from '../../core/attachment-document';
import { t } from '../../core/i18n';
import type { CardContent, Repository } from '../../core/model';
import { callRustDomain } from '../../core/rust-core';
import { deleteSetting } from '../store';

type Receipt = { version: string; original: string; points: string };
type MoveReceipt = { kind: 'set'; original: string; points: string } | { kind: 'delete' };
type MovePlan =
  | { decision: 'none' }
  | { decision: 'false' }
  | { decision: 'apply'; moved: boolean; value: unknown; receipt: MoveReceipt | null };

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

export function planReadingPointMove(
  db: Pick<Repository, 'getSetting' | 'getNode' | 'setSetting'> & Parameters<typeof deleteSetting>[0],
  id: string,
  target: CardContent,
  previous: () => string | undefined,
): false | undefined | ((version: string) => void) {
  if (target.kind === 'folder') return;
  const key = 'cardReadingPoints:' + id;
  const receiptKey = 'kindPointMove:' + id;
  const raw = db.getSetting(key);
  const saved = db.getSetting(receiptKey) as Receipt | null;
  if (raw == null && !saved) return;
  const node = db.getNode(id, true);
  if (!node) return false;
  const plan = pointPlan<MovePlan>('planReadingPointMove', {
    target: { kind: target.kind, content: target.content, answer: target.answer },
    previous: previous() ?? null,
    raw: raw ?? null,
    saved: saved ?? null,
    node: { kind: node.kind, content: node.content, answer: node.answer, documents: null },
    from: cardDocuments(node.content, node.answer, node.documents),
    to: cardDocuments(target.content, target.answer),
  });
  if (plan.decision === 'none') return undefined;
  if (plan.decision === 'false') return false;
  const { moved, value, receipt } = plan;
  return version => {
    if (moved) db.setSetting(key, value);
    if (receipt?.kind === 'set')
      db.setSetting(receiptKey, { version, original: receipt.original, points: receipt.points });
    else if (receipt?.kind === 'delete') deleteSetting(db, receiptKey);
  };
}
