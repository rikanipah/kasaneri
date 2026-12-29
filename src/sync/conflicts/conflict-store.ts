/** 将排程冲突与同步回放一起持久化，文件输出可由这些记录恢复。 */
import { retiredConflict } from '../op-reducers';
import { callRustDomain } from '../../core/rust-core';
import type { Repository } from '../../core/model';
import type { SyncConflict } from '../op-reducers';

const prefix = 'syncConflictRecord:';
export interface StoredScheduleConflict {
  file: string;
  at: number;
  peer: string;
  /** 写入冲突时已核验的对端设备标识；旧记录可能缺失，缺失时不推测来源。 */
  peerDeviceId?: string;
  detail: SyncConflict;
  archived: boolean;
  reason?: string;
}
export function scheduleConflictFile(conflict: SyncConflict): string {
  return callRustDomain<string>('planSyncConflictFile', {
    opId: conflict.opId,
    localId: conflict.local?.id,
    localAt: conflict.localAt,
    opAt: conflict.opAt,
  });
}
export function rememberScheduleConflict(
  repository: Parameters<typeof retiredConflict>[0] & {
    readonly sync: Pick<Repository['sync'], 'rememberScheduleConflict'>;
  },
  detail: SyncConflict,
  peer = '',
  file = scheduleConflictFile(detail),
  peerDeviceId?: string,
): void {
  if (retiredConflict(repository, detail.nodeId, detail.opId, detail.local?.id)) return;
  repository.sync.rememberScheduleConflict(detail, peer, file, peerDeviceId);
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
