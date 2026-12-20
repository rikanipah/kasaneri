/** 在正式稍后日志写入的同一事务内应用累计标注和留存，保留可验证的取消来源。 */
import type { Repository } from '../core/model';
import { resolveLaterRule, type StudySettings } from '../core/settings';
import { readSchedule, recordStudyChange, recordTagChange } from '../sync/op-reducers';
import { setCardHoldRows, setNodeTagFlag } from './store';

export function applyLaterRule(db: Repository, settings: StudySettings, id: string, at: number) {
  const rule = resolveLaterRule(settings, id, key => db.reading.getNodeParentPriority(key)?.parent_id ?? null);
  const { threshold } = rule;
  if (!threshold) return;
  const count = db.reading.laterCount(id);
  if (count < threshold || (count - threshold) % Math.ceil(threshold / 2) !== 0) return;
  const prior = readSchedule(db, id)!;
  const added = !prior.later;
  if (added) {
    setNodeTagFlag(db, id, 'later', true);
    if (rule.action === 'tag') recordTagChange(db, id, at, prior, readSchedule(db, id)!);
  }
  if (rule.action === 'tag') return { added };
  setCardHoldRows(db, id, 'hold');
  const holdEvent = recordStudyChange(db, id, at, prior, readSchedule(db, id)!, undefined, { operation: 'schedule' });
  return { added, holdEvent: holdEvent ?? undefined };
}
