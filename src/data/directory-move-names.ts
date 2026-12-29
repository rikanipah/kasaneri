/** 校验待办目录移动撤销时的可选自动命名记录，兼容旧载荷。 */
import { t } from '../core/i18n';
import { isZoneNameUndo, type ZoneNameUndo } from '../core/zone-name-undo';

export type NameChange = { nameUndo?: ZoneNameUndo };

export function restoreOptions(expectedParentId: string | null, nameUndo: unknown) {
  return { expectedParentId, ...readNameChange(nameUndo) };
}

export function readNameChange(value: unknown): NameChange {
  if (value === undefined) return {};
  if (!isZoneNameUndo(value)) throw Error(t('无效请求。'));
  return { nameUndo: value };
}
