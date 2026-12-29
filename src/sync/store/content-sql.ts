/** 内容同步存储：版本表、接收进度、对端水位与孤儿回收 SQL。 */
import type { Repository } from '../../core/model';
import { studyClearSession } from './study-clear-sql';

// 每个存储操作仅允许自己的固定语句和调用方式。
type ContentStatement<SQL extends string, Mode extends 'get' | 'all' | 'run'> = {
  readonly query: (sql: SQL) => Pick<ReturnType<Repository['query']>, Mode>;
};

type StoredVersion = { version_id: string; node_id: string; parents: string; value: string; created_at: number };

/** 只接受设备显示名：去控制字符、截到 80 字，路径样式（含 / 或 \）一律视为未知。 */
export function normalizeOriginDeviceName(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value
    .replace(/[\u0000-\u001f\u007f]/gu, '')
    .trim()
    .slice(0, 80);
  if (!name || /[\\/]/u.test(name)) return undefined;
  return name;
}

// 来源与正文分开存储，旧端仍可直接校验 value，删除墓碑也保留来源。
const insertOriginSql = "INSERT OR REPLACE INTO settings(key,value) VALUES('syncContentOrigin:'||?,json_quote(?))";
const originColumn =
  "(SELECT json_extract(value,'$') FROM settings WHERE key='syncContentOrigin:'||v.version_id) AS origin_name";

const readMaxContentSeqSql = 'SELECT COALESCE(MAX(seq),0) AS seq FROM sync_content_versions';
export function readMaxContentSeq(repository: ContentStatement<typeof readMaxContentSeqSql, 'get'>): number {
  const row = repository.query(readMaxContentSeqSql).get() as { seq?: unknown } | undefined;
  return Number(row?.seq) || 0;
}

const hasContentVersionSql = 'SELECT 1 FROM sync_content_versions WHERE version_id=?';
export function hasContentVersion(
  repository: ContentStatement<typeof hasContentVersionSql, 'get'>,
  versionId: string,
): boolean {
  return Boolean(repository.query(hasContentVersionSql).get(versionId));
}

const insertContentVersionSql =
  'INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at,seq) VALUES(?,?,?,?,?,?)';
export function insertContentVersion(
  repository: ContentStatement<typeof insertContentVersionSql | typeof insertOriginSql, 'run'>,
  versionId: string,
  nodeId: string,
  parents: string,
  value: string,
  createdAt: number,
  seq: number,
  originDeviceName?: unknown,
): void {
  repository.query(insertContentVersionSql).run(versionId, nodeId, parents, value, createdAt, seq);
  const name = normalizeOriginDeviceName(originDeviceName);
  if (name) repository.query(insertOriginSql).run(versionId, name);
}

const insertPendingNodeSql = 'INSERT OR IGNORE INTO sync_content_pending VALUES(?)';
export function insertPendingNode(
  repository: ContentStatement<typeof insertPendingNodeSql, 'run'>,
  nodeId: string,
): void {
  repository.query(insertPendingNodeSql).run(nodeId);
}

const readLocalVersionRowSql = `SELECT v.*,${originColumn} FROM sync_content_local l
      JOIN sync_content_versions v ON v.version_id=l.version_id WHERE l.node_id=?`;
export function readLocalVersionRow(
  repository: ContentStatement<typeof readLocalVersionRowSql, 'get'>,
  nodeId: string,
): StoredVersion | undefined {
  return repository.query(readLocalVersionRowSql).get(nodeId) as StoredVersion | undefined;
}

const readLocalVersionIdsSql = 'SELECT version_id,applied_version_id FROM sync_content_local WHERE node_id=?';
export function readLocalVersionIds(
  repository: ContentStatement<typeof readLocalVersionIdsSql, 'get'>,
  nodeId: string,
): { version_id: string; applied_version_id: string | null } | undefined {
  return repository.query(readLocalVersionIdsSql).get(nodeId) as
    | { version_id: string; applied_version_id: string | null }
    | undefined;
}

const writeLocalVersionSql = `INSERT INTO sync_content_local(node_id,version_id,applied_version_id) VALUES(?,?,?)
      ON CONFLICT(node_id) DO UPDATE SET version_id=excluded.version_id,applied_version_id=excluded.applied_version_id`;
export function writeLocalVersion(
  repository: ContentStatement<typeof writeLocalVersionSql, 'run'>,
  nodeId: string,
  versionId: string,
  appliedVersionId: string | null,
): void {
  repository.query(writeLocalVersionSql).run(nodeId, versionId, appliedVersionId);
}

const deleteDirtyNodeSql = 'DELETE FROM sync_content_dirty WHERE node_id=?';
export function deleteDirtyNode(repository: ContentStatement<typeof deleteDirtyNodeSql, 'run'>, nodeId: string): void {
  repository.query(deleteDirtyNodeSql).run(nodeId);
}

const isDirtyNodeSql = 'SELECT 1 FROM sync_content_dirty WHERE node_id=?';
export function isDirtyNode(repository: ContentStatement<typeof isDirtyNodeSql, 'get'>, nodeId: string): boolean {
  return Boolean(repository.query(isDirtyNodeSql).get(nodeId));
}

const hasAnyDirtyNodeSql = 'SELECT 1 FROM sync_content_dirty LIMIT 1';
export function hasAnyDirtyNode(repository: ContentStatement<typeof hasAnyDirtyNodeSql, 'get'>): boolean {
  return Boolean(repository.query(hasAnyDirtyNodeSql).get());
}

const readNodeContentRowSql =
  'SELECT kind,parent_id,source_id,title,content,answer,content_objects,answer_objects,anchor,position,priority,deleted_at FROM nodes WHERE id=?';
export function readNodeContentRow<T>(
  repository: ContentStatement<typeof readNodeContentRowSql, 'get'>,
  nodeId: string,
): T | undefined {
  return repository.query(readNodeContentRowSql).get(nodeId) as T | undefined;
}

const updateAppliedVersionSql = 'UPDATE sync_content_local SET applied_version_id=? WHERE node_id=?';
export function updateAppliedVersion(
  repository: ContentStatement<typeof updateAppliedVersionSql, 'run'>,
  nodeId: string,
  versionId: string,
): void {
  repository.query(updateAppliedVersionSql).run(versionId, nodeId);
}

const enqueueUntrackedDirtySql = `
        INSERT OR IGNORE INTO sync_content_dirty(node_id)
        SELECT n.id FROM nodes n
        LEFT JOIN sync_content_local l ON l.node_id=n.id
        WHERE n.deleted_at IS NULL AND l.node_id IS NULL
      `;
export function enqueueUntrackedDirty(repository: ContentStatement<typeof enqueueUntrackedDirtySql, 'run'>): number {
  return Number(repository.query(enqueueUntrackedDirtySql).run().changes);
}

const queueAllActiveDirtySql = `
      INSERT OR IGNORE INTO sync_content_dirty(node_id)
      SELECT id FROM nodes WHERE deleted_at IS NULL
    `;
export function queueAllActiveDirty(repository: ContentStatement<typeof queueAllActiveDirtySql, 'run'>): number {
  return Number(repository.query(queueAllActiveDirtySql).run().changes);
}

const deleteAllPeerSeqSql = 'DELETE FROM sync_content_peer_seq';
export function deleteAllPeerSeq(repository: ContentStatement<typeof deleteAllPeerSeqSql, 'run'>): number {
  return Number(repository.query(deleteAllPeerSeqSql).run().changes);
}

const findOrphanNodesSql = `SELECT v.node_id AS nodeId FROM sync_content_versions v
      WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=v.node_id)
      GROUP BY v.node_id
      HAVING count(*)=sum(CASE WHEN v.created_at<=? AND COALESCE(v.seq,0)<=? THEN 1 ELSE 0 END)
      LIMIT ?`;
export function findOrphanNodes(
  repository: ContentStatement<typeof findOrphanNodesSql, 'all'>,
  before: number,
  confirmed: number,
  limit: number,
): Array<{ nodeId: string }> {
  return repository.query(findOrphanNodesSql).all(before, confirmed, limit) as Array<{ nodeId: string }>;
}

const deleteContentLocalSql = 'DELETE FROM sync_content_local WHERE node_id=?';
export function deleteContentLocal(
  repository: ContentStatement<typeof deleteContentLocalSql, 'run'>,
  nodeId: string,
): void {
  repository.query(deleteContentLocalSql).run(nodeId);
}

const deleteContentPendingSql = 'DELETE FROM sync_content_pending WHERE node_id=?';
export function deleteContentPending(
  repository: ContentStatement<typeof deleteContentPendingSql, 'run'>,
  nodeId: string,
): void {
  repository.query(deleteContentPendingSql).run(nodeId);
}

const deleteContentDeletedScheduleSql = 'DELETE FROM sync_content_deleted_schedule WHERE node_id=?';
export function deleteContentDeletedSchedule(
  repository: ContentStatement<typeof deleteContentDeletedScheduleSql, 'run'>,
  nodeId: string,
): void {
  repository.query(deleteContentDeletedScheduleSql).run(nodeId);
}

const deleteOriginsSql =
  "DELETE FROM settings WHERE key IN (SELECT 'syncContentOrigin:'||version_id FROM sync_content_versions WHERE node_id=?)";
const deleteContentVersionsSql = 'DELETE FROM sync_content_versions WHERE node_id=?';
export function deleteContentVersions(
  repository: ContentStatement<typeof deleteContentVersionsSql | typeof deleteOriginsSql, 'run'>,
  nodeId: string,
): number {
  repository.query(deleteOriginsSql).run(nodeId);
  return Number(repository.query(deleteContentVersionsSql).run(nodeId).changes);
}

const readDirtyNodeIdsSql = 'SELECT node_id FROM sync_content_dirty ORDER BY node_id LIMIT ?';
export function readDirtyNodeIds(
  repository: ContentStatement<typeof readDirtyNodeIdsSql, 'all'>,
  limit: number,
): Array<{ node_id: string }> {
  return repository.query(readDirtyNodeIdsSql).all(limit) as Array<{
    node_id: string;
  }>;
}

const readVersionIdsAfterSql =
  'SELECT version_id FROM sync_content_versions WHERE version_id>? ORDER BY version_id LIMIT ?';
export function readVersionIdsAfter(
  repository: ContentStatement<typeof readVersionIdsAfterSql, 'all'>,
  after: string,
  limit: number,
): Array<{ version_id: string }> {
  return repository.query(readVersionIdsAfterSql).all(after, limit) as Array<{ version_id: string }>;
}

const readVersionsSinceSql = 'SELECT version_id,seq FROM sync_content_versions WHERE seq>? ORDER BY seq LIMIT ?';
export function readVersionsSince(
  repository: ContentStatement<typeof readVersionsSinceSql, 'all'>,
  since: number,
  limit: number,
): Array<{ version_id: string; seq: number }> {
  return repository.query(readVersionsSinceSql).all(since, limit) as Array<{ version_id: string; seq: number }>;
}

const readPeerSeqRowSql = 'SELECT index_id,seq FROM sync_content_peer_seq WHERE device_id=?';
export function readPeerSeqRow(
  repository: ContentStatement<typeof readPeerSeqRowSql, 'get'>,
  deviceId: string,
): { index_id: string; seq: number } | undefined {
  return repository.query(readPeerSeqRowSql).get(deviceId) as { index_id: string; seq: number } | undefined;
}

const writePeerSeqSql = `INSERT INTO sync_content_peer_seq(device_id,index_id,seq) VALUES(?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET index_id=excluded.index_id,seq=excluded.seq`;
export function writePeerSeq(
  repository: ContentStatement<typeof writePeerSeqSql, 'run'>,
  deviceId: string,
  indexId: string,
  seq: number,
): void {
  repository.query(writePeerSeqSql).run(deviceId, indexId, seq);
}

const readAckReceiptsSql = "SELECT value FROM settings WHERE key GLOB 'syncContentAck:*'";
export function readAckReceipts(
  repository: ContentStatement<typeof readAckReceiptsSql, 'all'>,
): Array<{ value: string }> {
  return repository.query(readAckReceiptsSql).all() as Array<{
    value: string;
  }>;
}

const readNodeVersionIdsSql =
  'SELECT node_id,version_id FROM sync_content_versions WHERE node_id IN (SELECT value FROM json_each(?))';
export function readNodeVersionIds(
  repository: ContentStatement<typeof readNodeVersionIdsSql, 'all'>,
  nodeIdsJson: string,
): Array<{ node_id: string; version_id: string }> {
  return repository.query(readNodeVersionIdsSql).all(nodeIdsJson) as Array<{ node_id: string; version_id: string }>;
}

const readAckReceiptEntriesSql = "SELECT key,value FROM settings WHERE key GLOB 'syncContentAck:*'";
export function readAckReceiptEntries(
  repository: ContentStatement<typeof readAckReceiptEntriesSql, 'all'>,
): Array<{ key: string; value: string }> {
  return repository.query(readAckReceiptEntriesSql).all() as Array<{ key: string; value: string }>;
}

const publishConfirmedVersionsSql = `UPDATE sync_content_local SET applied_version_id=version_id
      WHERE applied_version_id IS NOT version_id
        AND version_id IN(SELECT version_id FROM sync_content_versions WHERE seq<=?)`;
export function publishConfirmedVersions(
  repository: ContentStatement<typeof publishConfirmedVersionsSql, 'run'>,
  confirmed: number,
): void {
  repository.query(publishConfirmedVersionsSql).run(confirmed);
}

const findMissingVersionIdsSql = `SELECT requested.value AS id FROM json_each(?) requested
      LEFT JOIN sync_content_versions v ON v.version_id=requested.value
      WHERE v.version_id IS NULL ORDER BY requested.key`;
export function findMissingVersionIds(
  repository: ContentStatement<typeof findMissingVersionIdsSql, 'all'>,
  idsJson: string,
): Array<{ id: string }> {
  return repository.query(findMissingVersionIdsSql).all(idsJson) as Array<{ id: string }>;
}

const readExistingVersionIdsSql = `SELECT requested.value AS id FROM json_each(?) requested
      JOIN sync_content_versions v ON v.version_id=requested.value ORDER BY requested.key`;
export function readExistingVersionIds(
  repository: ContentStatement<typeof readExistingVersionIdsSql, 'all'>,
  idsJson: string,
): Array<{ id: string }> {
  return repository.query(readExistingVersionIdsSql).all(idsJson) as Array<{ id: string }>;
}

const readVersionsByIdsSql = `SELECT v.*,${originColumn} FROM json_each(?) requested
      JOIN sync_content_versions v ON v.version_id=requested.value ORDER BY requested.key`;
export function readVersionsByIds(
  repository: ContentStatement<typeof readVersionsByIdsSql, 'all'>,
  idsJson: string,
): StoredVersion[] {
  return repository.query(readVersionsByIdsSql).all(idsJson) as StoredVersion[];
}

const readVersionGraphSql = 'SELECT version_id,node_id,parents,created_at FROM sync_content_versions WHERE node_id=?';
export function readVersionGraph(
  repository: ContentStatement<typeof readVersionGraphSql, 'all'>,
  nodeId: string,
): Array<{ version_id: string; node_id: string; parents: string; created_at: number }> {
  return repository.query(readVersionGraphSql).all(nodeId) as Array<{
    version_id: string;
    node_id: string;
    parents: string;
    created_at: number;
  }>;
}

const readPendingNodeIdsSql = 'SELECT node_id FROM sync_content_pending ORDER BY node_id';
export function readPendingNodeIds(
  repository: ContentStatement<typeof readPendingNodeIdsSql, 'all'>,
): Array<{ node_id: string }> {
  return repository.query(readPendingNodeIdsSql).all() as Array<{
    node_id: string;
  }>;
}

// 一次查出本批版本涉及节点里已在本机清除的卡片，等价于逐个 localClearId 非空。
const readClearedNodeIdsSql = `SELECT DISTINCT node_id FROM study_operations
  WHERE session_id=? AND node_id IN (SELECT value FROM json_each(?))`;
export function readClearedNodeIds(
  repository: ContentStatement<typeof readClearedNodeIdsSql, 'all'>,
  nodeIdsJson: string,
): string[] {
  const rows = repository.query(readClearedNodeIdsSql).all(studyClearSession, nodeIdsJson) as Array<{
    node_id: string;
  }>;
  return rows.map(row => String(row.node_id));
}

const pendingNodeSql = 'SELECT 1 FROM sync_content_pending WHERE node_id=?';
type PendingNodeReader = {
  readonly query: (sql: typeof pendingNodeSql) => Pick<ReturnType<Repository['query']>, 'get'>;
};

export function hasPendingNode(repository: PendingNodeReader, nodeId: string): boolean {
  return Boolean(repository.query(pendingNodeSql).get(nodeId));
}

const deletePendingNodeSql = 'DELETE FROM sync_content_pending WHERE node_id=?';
export function deletePendingNode(
  repository: ContentStatement<typeof deletePendingNodeSql, 'run'>,
  nodeId: string,
): void {
  repository.query(deletePendingNodeSql).run(nodeId);
}

const isPurgedNodeSql = 'SELECT 1 FROM trash WHERE node_id=? AND purged_at IS NOT NULL';
export function isPurgedNode(repository: ContentStatement<typeof isPurgedNodeSql, 'get'>, nodeId: string): boolean {
  return Boolean(repository.query(isPurgedNodeSql).get(nodeId));
}

const readLiveChildIdsSql = 'SELECT id FROM nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY id';
export function readLiveChildIds(
  repository: ContentStatement<typeof readLiveChildIdsSql, 'all'>,
  nodeId: string,
): Array<{ id: string }> {
  return repository.query(readLiveChildIdsSql).all(nodeId) as Array<{ id: string }>;
}

const nodeExistsSql = 'SELECT 1 FROM nodes WHERE id=?';
export function nodeExists(repository: ContentStatement<typeof nodeExistsSql, 'get'>, id: string): boolean {
  return Boolean(repository.query(nodeExistsSql).get(id));
}

const readDeletedScheduleSql = 'SELECT review,reading FROM sync_content_deleted_schedule WHERE node_id=?';
export function readDeletedSchedule(
  repository: ContentStatement<typeof readDeletedScheduleSql, 'get'>,
  nodeId: string,
): { review: number; reading: number } | undefined | null {
  return repository.query(readDeletedScheduleSql).get(nodeId) as { review: number; reading: number } | undefined | null;
}

const setReviewEnabledSql = 'UPDATE review_cards SET enabled=?,revision=revision+1 WHERE node_id=?';
export function setReviewEnabled(
  repository: ContentStatement<typeof setReviewEnabledSql, 'run'>,
  nodeId: string,
  enabled: number,
): void {
  repository.query(setReviewEnabledSql).run(enabled, nodeId);
}

const setReadingEnabledSql = 'UPDATE reading_state SET enabled=?,revision=revision+1 WHERE node_id=?';
export function setReadingEnabled(
  repository: ContentStatement<typeof setReadingEnabledSql, 'run'>,
  nodeId: string,
  enabled: number,
): void {
  repository.query(setReadingEnabledSql).run(enabled, nodeId);
}

const readEditChoiceSql = 'SELECT value FROM settings WHERE key=?';
export function readEditChoice(repository: ContentStatement<typeof readEditChoiceSql, 'get'>, nodeId: string) {
  const row = repository.query(readEditChoiceSql).get(`syncContentEditChoice:${nodeId}`) as
    | { value: string }
    | undefined;
  // 已损坏或显式写空的记录仍然存在，不能按「从未在本机裁决」降级。
  if (!row) return undefined;
  try {
    return JSON.parse(row.value) as unknown;
  } catch {
    return null;
  }
}

// 删除前在同一事务内读两类完整历史，已撤销的记录也不能被当成空历史。
const deletionEventsSql = `SELECT event_id,undone_at FROM review_log WHERE node_id=?
  UNION ALL SELECT event_id,undone_at FROM reading_log WHERE node_id=?`;
export function readDeletionEvents(db: ContentStatement<typeof deletionEventsSql, 'all'>, nodeId: string) {
  return db.query(deletionEventsSql).all(nodeId, nodeId) as { event_id: string; undone_at: number | null }[];
}

// 核对单卡是否存在未解决排程冲突或同毫秒多条有效记录。
const deletionScheduleConflictSql = `SELECT 1 FROM settings
  WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value)
    AND json_extract(value,'$.detail.nodeId')=? AND json_extract(value,'$.archived')=0
  UNION ALL SELECT 1 FROM (
    SELECT 1 FROM review_log WHERE node_id=? AND undone_at IS NULL AND algorithm_version<>'anki:historical'
    GROUP BY reviewed_at HAVING count(*)>1
  )
  UNION ALL SELECT 1 FROM (
    SELECT 1 FROM reading_log WHERE node_id=? AND undone_at IS NULL
    GROUP BY reviewed_at HAVING count(*)>1
  ) LIMIT 1`;
export function hasDeletionScheduleConflict(
  db: ContentStatement<typeof deletionScheduleConflictSql, 'get'>,
  nodeId: string,
): boolean {
  return Boolean(db.query(deletionScheduleConflictSql).get(nodeId, nodeId, nodeId));
}

const activeDescendantIdsSql = `WITH RECURSIVE tree(id) AS (
  SELECT id FROM nodes WHERE parent_id=? AND deleted_at IS NULL
  UNION ALL SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id WHERE n.deleted_at IS NULL
) SELECT id FROM tree`;
export function readActiveDescendantIds(
  db: ContentStatement<typeof activeDescendantIdsSql, 'all'>,
  nodeId: string,
): string[] {
  return (db.query(activeDescendantIdsSql).all(nodeId) as Array<{ id: string }>).map(row => String(row.id));
}

// 仅归档删除裁决落地时已存在的排程冲突。之后离线到达的新记录不受影响。
const archiveDeletedCardSql = `UPDATE settings
  SET value=json_set(value,'$.archived',json('true'),'$.reason','content-deletion')
  WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value)
  AND json_extract(value,'$.detail.nodeId')=?1 AND json_extract(value,'$.archived')=0
  AND NOT EXISTS(SELECT 1 FROM nodes WHERE id=?1 AND deleted_at IS NULL)`;
export function archiveDeletedCardConflicts(db: ContentStatement<typeof archiveDeletedCardSql, 'run'>, id: string) {
  db.query(archiveDeletedCardSql).run(id);
}
