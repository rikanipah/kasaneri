/** 将排程冲突与同步回放一起持久化，文件输出可由这些记录恢复。 */
import { retiredConflict } from '../op-reducers';
import { createHash } from 'node:crypto';
import type { Repository } from '../../core/model';
import type { SyncConflict } from '../op-reducers';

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
  repository: Parameters<typeof retiredConflict>[0] & {
    readonly sync: Pick<Repository['sync'], 'rememberScheduleConflict'>;
  },
  detail: SyncConflict,
  peer = '',
  file = scheduleConflictFile(detail),
): void {
  if (retiredConflict(repository, detail.nodeId, detail.opId, detail.local?.id)) return;
  repository.sync.rememberScheduleConflict(detail, peer, file);
}
export function storedScheduleConflicts(repository: {
  readonly sync: { listSettingsByGlob(pattern: 'syncConflictRecord:*', orderDesc: true): string[] };
}): StoredScheduleConflict[] {
  return repository.sync.listSettingsByGlob('syncConflictRecord:*', true).map(raw => JSON.parse(raw));
}
export function archiveScheduleConflict(
  repository: {
    getSetting(key: `syncConflictRecord:${string}`): unknown;
    setSetting(key: `syncConflictRecord:${string}`, value: StoredScheduleConflict): void;
  },
  file: string,
  reason: string,
): void {
  const key = `${prefix}${file}` as const,
    record = repository.getSetting(key) as StoredScheduleConflict | null;
  if (record && !record.archived) repository.setSetting(key, { ...record, archived: true, reason });
}
