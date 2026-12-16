/** 会话输入的旧库/新库刻度边界。 */
import { t } from '../../core/i18n';
import { isPriorityInteger } from '../../core/priority-queue';

export function priorityInput(input: number | null, ascending: boolean): number | null {
  const max = ascending ? 10 : 9;
  if (input !== null && !isPriorityInteger(input, max)) throw Error(t('优先度需为 0 到 {0} 的整数。', max));
  // 旧「清除优先度」入口仍可能发 null；新刻度的未设置值一直保存为 0。
  return ascending ? (input ?? 0) : input;
}
