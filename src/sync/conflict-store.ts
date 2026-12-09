/** 将排程冲突与同步回放一起持久化，文件输出可由这些记录恢复。 */
import { createHash } from 'node:crypto';
import type { Repository } from '../data/database';
import type { SyncConflict } from './engine';

const prefix = 'syncConflictRecord:';
export interface StoredScheduleConflict {
  file: string;
  at: number;
  peer: string;
  detail: SyncConflict;
  archived: boolean;
  reason?: string;
}
export function scheduleConflictFile(conflict: SyncConflict): string {
  const date = new Date(Number(conflict.opAt));
  const stamp = (Number.isFinite(date.getTime()) ? date : new Date(0)).toISOString().replace(/[:.]/g, '-');
  const id = createHash('sha256')
    .update(JSON.stringify([conflict.opId, conflict.local?.id, conflict.localAt]))
    .digest('hex')
    .slice(0, 20);
  return stamp + '_' + id + '.json';
}
export function rememberScheduleConflict(
  repository: Repository,
  detail: SyncConflict,
  peer = '',
  file = scheduleConflictFile(detail),
): void {
  if (!/^[0-9TZ-]+_[a-f0-9]{20}\.json$/.test(file) || !detail?.nodeId || !detail.incoming) return;
  const key = prefix + file,
    previous = repository.getSetting(key) as StoredScheduleConflict | null;
  if (previous) {
    if (peer && !previous.peer) repository.setSetting(key, { ...previous, peer });
    return;
  }
  repository.setSetting(key, { file, at: detail.opAt, peer, detail, archived: false } satisfies StoredScheduleConflict);
}
export function storedScheduleConflicts(repository: Repository): StoredScheduleConflict[] {
  return repository
    .query("SELECT value FROM settings WHERE key GLOB 'syncConflictRecord:*' ORDER BY key DESC")
    .all()
    .map(row => JSON.parse(String(row.value)));
}
export function archiveScheduleConflict(repository: Repository, file: string, reason: string): void {
  const key = prefix + file,
    record = repository.getSetting(key) as StoredScheduleConflict | null;
  if (record && !record.archived) repository.setSetting(key, { ...record, archived: true, reason });
}
