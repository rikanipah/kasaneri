/** 只给实际切换搁置状态的事件排同毫秒顺序。迟到的加入不能覆盖较新的解除。 */
import { t } from '../../core/i18n';
import type { SyncOp } from './engine';
import { lastBurialChange } from '../store';
import type { Schedule } from './schedule-state';

function changed(before: Schedule, after: Schedule) {
  return !!before.buried !== !!after.buried || before.buriedUntil !== after.buriedUntil;
}

export function burialOrder(
  db: Parameters<typeof lastBurialChange>[0],
  id: string,
  at: number,
  before: Schedule,
  after: Schedule,
) {
  if (!changed(before, after)) return undefined;
  const prev = lastBurialChange(db, id, at, true);
  return prev?.at === at ? prev.ordinal + 1 : 1;
}

export function lateBurial(
  db: Parameters<typeof lastBurialChange>[0],
  op: SyncOp,
  before: Schedule,
  after: Schedule,
  order?: number,
) {
  const toggle = changed(before, after);
  if (order !== undefined && (!toggle || !Number.isSafeInteger(order) || order <= 0 || order > 2147483647))
    throw Error(t('同步中的排程状态无效。'));
  if (!toggle) return false;
  if (
    after.buriedUntil !== undefined &&
    (after.buriedUntil <= op.reviewedAt || after.buriedUntil - op.reviewedAt > 2 * 86400000)
  )
    throw Error(t('同步中的排程状态无效。'));
  const prev = lastBurialChange(db, op.nodeId, op.reviewedAt);
  if (!prev) return false;
  const ordinal = order ?? 0;
  return prev.at > op.reviewedAt || prev.ordinal > ordinal || (prev.ordinal === ordinal && prev.id >= op.id);
}
