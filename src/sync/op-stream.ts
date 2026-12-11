/** 同步事件单调游标流：按 `seq` 增量收发，避免全量事件编号驻留内存。 */
import { randomUUID } from 'node:crypto';
import type { Repository } from '../data/database';

const INDEX_KEY = 'syncOpIndexId';

/** 本机事件流的稳定标识，用于让对端判断游标是否仍可用。 */
export function syncOpIndexId(repository: Repository): string {
  const existing = repository.getSetting(INDEX_KEY);
  if (typeof existing === 'string' && existing) return existing;
  const created = randomUUID();
  repository.setSetting(INDEX_KEY, created);
  return created;
}

export type SyncOpKind = 'review' | 'reading' | 'study' | 'memory' | 'retired';

/** 追加一条待同步事件；与业务写入同事务，事件重复时保持幂等。 */
export function appendSyncOp(repository: Repository, kind: SyncOpKind, eventId: string): void {
  repository.query('INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES(?,?)').run(kind, eventId);
}

/** 重新推进已有事件在流中的序号，用于撤销等原地更新后让对端重新拉取。 */
export function touchSyncOp(repository: Repository, kind: SyncOpKind, eventId: string): void {
  repository.query('DELETE FROM sync_op_stream WHERE event_id=?').run(eventId);
  repository.query('INSERT INTO sync_op_stream(kind,event_id) VALUES(?,?)').run(kind, eventId);
}

export function maxSyncOpSeq(repository: Repository): number {
  const row = repository.query('SELECT MAX(seq) AS seq FROM sync_op_stream').get() as
    | { seq: number | null }
    | undefined;
  return Number(row?.seq ?? 0);
}

/** 取一段 `seq` 连续窗口；返回的 `nextSeq` 即使本段没有可下发操作也会前移。 */
export function syncOpWindow(
  repository: Repository,
  sinceSeq: number,
  limit: number,
  studyChanges: boolean,
): { ids: string[]; nextSeq: number; more: boolean } {
  const rows = repository
    .query(
      `SELECT seq,event_id AS id FROM sync_op_stream WHERE seq>?${
        studyChanges ? '' : " AND kind<>'study'"
      } ORDER BY seq LIMIT ?`,
    )
    .all(sinceSeq, limit + 1) as Array<{ seq: number; id: string }>;
  if (!rows.length) return { ids: [], nextSeq: sinceSeq, more: false };
  const page = rows.slice(0, limit);
  return {
    ids: page.map(row => String(row.id)),
    nextSeq: Number(page[page.length - 1]!.seq),
    more: rows.length > limit,
  };
}

/** 消费方记录的进度：`device_id` 是事件生产方，`index_id` 是该方的事件流标识。 */
export function readSyncOpCursor(repository: Repository, deviceId: string, indexId: string): number {
  const row = repository
    .query('SELECT seq FROM sync_op_peer_cursor WHERE device_id=? AND index_id=?')
    .get(deviceId, indexId) as { seq: number } | undefined;
  return row ? Number(row.seq) : 0;
}

export function writeSyncOpCursor(
  repository: Repository,
  deviceId: string,
  indexId: string,
  seq: number,
  now = Date.now(),
): void {
  if (!Number.isSafeInteger(seq) || seq < 0) return;
  repository
    .query(`INSERT INTO sync_op_peer_cursor(device_id,index_id,seq,updated_at) VALUES(?,?,?,?)
    ON CONFLICT(device_id,index_id) DO UPDATE SET seq=MAX(seq,excluded.seq),updated_at=excluded.updated_at`)
    .run(deviceId, indexId, seq, now);
}
