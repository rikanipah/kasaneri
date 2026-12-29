/** 在正式稍后日志写入的同一事务内应用累计标注和留存，保留可验证的取消来源。 */
import { callRustDomain } from '../core/rust-core';
import type { Repository } from '../core/model';
import type { StudySettings } from '../core/settings';
import { readSchedule, recordStudyChange, recordTagChange } from '../sync/op-reducers';
import { setCardHoldRows, setNodeTagFlag } from './store';

function ancestorMap(db: Repository, id: string): Record<string, string | null> {
  const rows = db.reading.queryNodeAncestors([id]) as Array<{ id: string; parent_id: string | null }>;
  const parent: Record<string, string | null> = {};
  for (const row of rows) parent[row.id] = row.parent_id ?? null;
  return parent;
}

export function applyLaterRule(db: Repository, settings: StudySettings, id: string, at: number) {
  const { threshold, action, triggered } = callRustDomain<{
    threshold: number;
    action: 'hold' | 'tag';
    triggered: boolean;
  }>('laterTrigger', {
    settings: {
      laterThreshold: settings.laterThreshold,
      laterAction: settings.laterAction,
      laterFolders: settings.laterFolders,
    },
    id,
    parent: ancestorMap(db, id),
    laterCount: db.reading.laterCount(id),
  });
  if (!threshold || !triggered) return;
  const prior = readSchedule(db, id)!;
  const added = !prior.later;
  if (added) {
    setNodeTagFlag(db, id, 'later', true);
    if (action === 'tag') recordTagChange(db, id, at, prior, readSchedule(db, id)!);
  }
  if (action === 'tag') return { added };
  setCardHoldRows(db, id, 'hold');
  const holdEvent = recordStudyChange(db, id, at, prior, readSchedule(db, id)!, undefined, { operation: 'schedule' });
  return { added, holdEvent: holdEvent ?? undefined };
}
