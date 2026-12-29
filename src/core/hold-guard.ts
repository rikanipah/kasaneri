/** 留存判断批量多选三分支校验与统一提示文案。 */
import { t } from './i18n';

export type HoldBatchOperation = 'delete' | 'unhold' | 'hold' | 'enable' | 'move' | 'changeKind' | 'resetTodo';
export type HoldSelectionKind = 'none' | 'normal' | 'hold' | 'mixed';

export function classifyHoldSelection(cardIds: readonly string[], holdIds: ReadonlySet<string>): HoldSelectionKind {
  let hasHold = false;
  let hasNormal = false;
  for (const id of cardIds) {
    if (holdIds.has(id)) hasHold = true;
    else hasNormal = true;
    if (hasHold && hasNormal) return 'mixed';
  }
  if (hasHold) return 'hold';
  if (hasNormal) return 'normal';
  return 'none';
}

export function assertHoldBatchAllowed(
  cardIds: readonly string[],
  holdIds: ReadonlySet<string>,
  operation: HoldBatchOperation,
): HoldSelectionKind {
  const kind = classifyHoldSelection(cardIds, holdIds);
  if (kind === 'mixed' && operation !== 'unhold' && operation !== 'delete') {
    throw Error(t('所选卡片中包含处于留存判断的卡片，无法执行此操作。请分开选择。'));
  }
  if (kind === 'hold' && ['enable', 'move', 'changeKind', 'resetTodo'].includes(operation)) {
    throw Error(t('所选卡片均处于留存判断，请先取消留存判断后再执行此操作。'));
  }
  return kind;
}
