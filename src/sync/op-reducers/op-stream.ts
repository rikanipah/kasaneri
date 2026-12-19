/** 同步事件单调游标流：按 `seq` 增量收发，避免全量事件编号驻留内存。 */
import { randomUUID } from 'node:crypto';
import type { Repository } from '../../core/model';

type StreamAccess<K extends keyof Repository['sync']> = { readonly sync: Pick<Repository['sync'], K> };

const INDEX_KEY = 'syncOpIndexId';
type IndexReader = { getSetting(key: typeof INDEX_KEY): unknown };
type IndexWriter = IndexReader & { setSetting(key: typeof INDEX_KEY, value: string): void };

/** 握手只看已有索引；未通过版本检查之前不得初始化。 */
export function readSyncOpIndexId(repository: IndexReader): string | null {
  const existing = repository.getSetting(INDEX_KEY);
  return typeof existing === 'string' && existing ? existing : null;
}

/** 本机事件流的稳定标识，用于让对端判断游标是否仍可用。 */
export function syncOpIndexId(repository: IndexWriter): string {
  const existing = readSyncOpIndexId(repository);
  if (existing) return existing;
  const created = randomUUID();
  repository.setSetting(INDEX_KEY, created);
  return created;
}

export type SyncOpKind = 'review' | 'reading' | 'study' | 'memory' | 'retired';

/** 追加一条待同步事件；与业务写入同事务，事件重复时保持幂等。 */
export function appendSyncOp(repository: StreamAccess<'appendSyncOp'>, kind: SyncOpKind, eventId: string): void {
  repository.sync.appendSyncOp(kind, eventId);
}

/** 重新推进已有事件在流中的序号，用于撤销等原地更新后让对端重新拉取。 */
export function touchSyncOp(repository: StreamAccess<'touchSyncOp'>, kind: SyncOpKind, eventId: string): void {
  repository.sync.touchSyncOp(kind, eventId);
}

export function maxSyncOpSeq(repository: StreamAccess<'maxSyncOpSeq'>): number {
  return repository.sync.maxSyncOpSeq();
}

/** 取一段 `seq` 连续窗口；返回的 `nextSeq` 即使本段没有可下发操作也会前移。 */
export function syncOpWindow(
  repository: StreamAccess<'syncOpWindow'>,
  sinceSeq: number,
  limit: number,
  studyChanges: boolean,
): { ids: string[]; nextSeq: number; more: boolean } {
  return repository.sync.syncOpWindow(sinceSeq, limit, studyChanges);
}

/** 消费方记录的进度：`device_id` 是事件生产方，`index_id` 是该方的事件流标识。 */
export function readSyncOpCursor(
  repository: StreamAccess<'readSyncOpCursor'>,
  deviceId: string,
  indexId: string,
): number {
  return repository.sync.readSyncOpCursor(deviceId, indexId);
}

export function writeSyncOpCursor(
  repository: StreamAccess<'writeSyncOpCursor'>,
  deviceId: string,
  indexId: string,
  seq: number,
  now = Date.now(),
): void {
  repository.sync.writeSyncOpCursor(deviceId, indexId, seq, now);
}
