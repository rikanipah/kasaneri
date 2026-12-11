/** 内容同步存储：版本表、接收进度、对端水位与孤儿回收 SQL。 */
import type { Repository } from '../../data/database';

type StoredVersion = { version_id: string; node_id: string; parents: string; value: string; created_at: number };

export function readMaxContentSeq(repository: Repository): number {
  const row = repository.query('SELECT COALESCE(MAX(seq),0) AS seq FROM sync_content_versions').get() as
    | { seq?: unknown }
    | undefined;
  return Number(row?.seq) || 0;
}

export function hasContentVersion(repository: Repository, versionId: string): boolean {
  return Boolean(repository.query('SELECT 1 FROM sync_content_versions WHERE version_id=?').get(versionId));
}

export function insertContentVersion(
  repository: Repository,
  versionId: string,
  nodeId: string,
  parents: string,
  value: string,
  createdAt: number,
  seq: number,
): void {
  repository
    .query('INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at,seq) VALUES(?,?,?,?,?,?)')
    .run(versionId, nodeId, parents, value, createdAt, seq);
}

export function insertPendingNode(repository: Repository, nodeId: string): void {
  repository.query('INSERT OR IGNORE INTO sync_content_pending VALUES(?)').run(nodeId);
}

export function readLocalVersionRow(repository: Repository, nodeId: string): StoredVersion | undefined {
  return repository
    .query(`SELECT v.* FROM sync_content_local l
      JOIN sync_content_versions v ON v.version_id=l.version_id WHERE l.node_id=?`)
    .get(nodeId) as StoredVersion | undefined;
}

export function readLocalVersionIds(
  repository: Repository,
  nodeId: string,
): { version_id: string; applied_version_id: string | null } | undefined {
  return repository.query('SELECT version_id,applied_version_id FROM sync_content_local WHERE node_id=?').get(nodeId) as
    | { version_id: string; applied_version_id: string | null }
    | undefined;
}

export function writeLocalVersion(
  repository: Repository,
  nodeId: string,
  versionId: string,
  appliedVersionId: string | null,
): void {
  repository
    .query(`INSERT INTO sync_content_local(node_id,version_id,applied_version_id) VALUES(?,?,?)
      ON CONFLICT(node_id) DO UPDATE SET version_id=excluded.version_id,applied_version_id=excluded.applied_version_id`)
    .run(nodeId, versionId, appliedVersionId);
}

export function deleteDirtyNode(repository: Repository, nodeId: string): void {
  repository.query('DELETE FROM sync_content_dirty WHERE node_id=?').run(nodeId);
}

export function isDirtyNode(repository: Repository, nodeId: string): boolean {
  return Boolean(repository.query('SELECT 1 FROM sync_content_dirty WHERE node_id=?').get(nodeId));
}

export function hasAnyDirtyNode(repository: Repository): boolean {
  return Boolean(repository.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get());
}

export function readNodeContentRow<T>(
  repository: Repository,
  columns: readonly string[],
  nodeId: string,
): T | undefined {
  return repository.query('SELECT ' + columns.join(',') + ' FROM nodes WHERE id=?').get(nodeId) as T | undefined;
}

export function updateAppliedVersion(repository: Repository, nodeId: string, versionId: string): void {
  repository.query('UPDATE sync_content_local SET applied_version_id=? WHERE node_id=?').run(versionId, nodeId);
}

export function enqueueUntrackedDirty(repository: Repository): number {
  return Number(
    repository
      .query(`
        INSERT OR IGNORE INTO sync_content_dirty(node_id)
        SELECT n.id FROM nodes n
        LEFT JOIN sync_content_local l ON l.node_id=n.id
        WHERE n.deleted_at IS NULL AND l.node_id IS NULL
      `)
      .run().changes,
  );
}

export function queueAllActiveDirty(repository: Repository): number {
  return Number(
    repository
      .query(`
      INSERT OR IGNORE INTO sync_content_dirty(node_id)
      SELECT id FROM nodes WHERE deleted_at IS NULL
    `)
      .run().changes,
  );
}

export function deleteAllPeerSeq(repository: Repository): number {
  return Number(repository.query('DELETE FROM sync_content_peer_seq').run().changes);
}

export function findOrphanNodes(
  repository: Repository,
  before: number,
  confirmed: number,
  limit: number,
): Array<{ nodeId: string }> {
  return repository
    .query(`SELECT v.node_id AS nodeId FROM sync_content_versions v
      WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=v.node_id)
      GROUP BY v.node_id
      HAVING count(*)=sum(CASE WHEN v.created_at<=? AND COALESCE(v.seq,0)<=? THEN 1 ELSE 0 END)
      LIMIT ?`)
    .all(before, confirmed, limit) as Array<{ nodeId: string }>;
}

export function deleteContentLocal(repository: Repository, nodeId: string): void {
  repository.query('DELETE FROM sync_content_local WHERE node_id=?').run(nodeId);
}

export function deleteContentPending(repository: Repository, nodeId: string): void {
  repository.query('DELETE FROM sync_content_pending WHERE node_id=?').run(nodeId);
}

export function deleteContentDeletedSchedule(repository: Repository, nodeId: string): void {
  repository.query('DELETE FROM sync_content_deleted_schedule WHERE node_id=?').run(nodeId);
}

export function deleteContentVersions(repository: Repository, nodeId: string): number {
  return Number(repository.query('DELETE FROM sync_content_versions WHERE node_id=?').run(nodeId).changes);
}

export function readDirtyNodeIds(repository: Repository, limit: number): Array<{ node_id: string }> {
  return repository.query('SELECT node_id FROM sync_content_dirty ORDER BY node_id LIMIT ?').all(limit) as Array<{
    node_id: string;
  }>;
}

export function readVersionIdsAfter(
  repository: Repository,
  after: string,
  limit: number,
): Array<{ version_id: string }> {
  return repository
    .query('SELECT version_id FROM sync_content_versions WHERE version_id>? ORDER BY version_id LIMIT ?')
    .all(after, limit) as Array<{ version_id: string }>;
}

export function readVersionsSince(
  repository: Repository,
  since: number,
  limit: number,
): Array<{ version_id: string; seq: number }> {
  return repository
    .query('SELECT version_id,seq FROM sync_content_versions WHERE seq>? ORDER BY seq LIMIT ?')
    .all(since, limit) as Array<{ version_id: string; seq: number }>;
}

export function readPeerSeqRow(
  repository: Repository,
  deviceId: string,
): { index_id: string; seq: number } | undefined {
  return repository.query('SELECT index_id,seq FROM sync_content_peer_seq WHERE device_id=?').get(deviceId) as
    | { index_id: string; seq: number }
    | undefined;
}

export function writePeerSeq(repository: Repository, deviceId: string, indexId: string, seq: number): void {
  repository
    .query(`INSERT INTO sync_content_peer_seq(device_id,index_id,seq) VALUES(?,?,?)
      ON CONFLICT(device_id) DO UPDATE SET index_id=excluded.index_id,seq=excluded.seq`)
    .run(deviceId, indexId, seq);
}

export function readAckReceipts(repository: Repository): Array<{ value: string }> {
  return repository.query("SELECT value FROM settings WHERE key GLOB 'syncContentAck:*'").all() as Array<{
    value: string;
  }>;
}

export function publishConfirmedVersions(repository: Repository, confirmed: number): void {
  repository
    .query(`UPDATE sync_content_local SET applied_version_id=version_id
      WHERE applied_version_id IS NOT version_id
        AND version_id IN(SELECT version_id FROM sync_content_versions WHERE seq<=?)`)
    .run(confirmed);
}

export function findMissingVersionIds(repository: Repository, idsJson: string): Array<{ id: string }> {
  return repository
    .query(`SELECT requested.value AS id FROM json_each(?) requested
      LEFT JOIN sync_content_versions v ON v.version_id=requested.value
      WHERE v.version_id IS NULL ORDER BY requested.key`)
    .all(idsJson) as Array<{ id: string }>;
}

export function readVersionsByIds(repository: Repository, idsJson: string): StoredVersion[] {
  return repository
    .query(`SELECT v.* FROM json_each(?) requested
      JOIN sync_content_versions v ON v.version_id=requested.value ORDER BY requested.key`)
    .all(idsJson) as StoredVersion[];
}

export function readVersionGraph(
  repository: Repository,
  nodeId: string,
): Array<{ version_id: string; node_id: string; parents: string; created_at: number }> {
  return repository
    .query('SELECT version_id,node_id,parents,created_at FROM sync_content_versions WHERE node_id=?')
    .all(nodeId) as Array<{ version_id: string; node_id: string; parents: string; created_at: number }>;
}

export function readPendingNodeIds(repository: Repository): Array<{ node_id: string }> {
  return repository.query('SELECT node_id FROM sync_content_pending ORDER BY node_id').all() as Array<{
    node_id: string;
  }>;
}

export function hasPendingNode(repository: Repository, nodeId: string): boolean {
  return Boolean(repository.query('SELECT 1 FROM sync_content_pending WHERE node_id=?').get(nodeId));
}

export function deletePendingNode(repository: Repository, nodeId: string): void {
  repository.query('DELETE FROM sync_content_pending WHERE node_id=?').run(nodeId);
}

export function isPurgedNode(repository: Repository, nodeId: string): boolean {
  return Boolean(repository.query('SELECT 1 FROM trash WHERE node_id=? AND purged_at IS NOT NULL').get(nodeId));
}

export function readLiveChildIds(repository: Repository, nodeId: string): Array<{ id: string }> {
  return repository
    .query('SELECT id FROM nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY id')
    .all(nodeId) as Array<{ id: string }>;
}

export function nodeExists(repository: Repository, id: string): boolean {
  return Boolean(repository.query('SELECT 1 FROM nodes WHERE id=?').get(id));
}

export function readDeletedSchedule(
  repository: Repository,
  nodeId: string,
): { review: number; reading: number } | undefined | null {
  return repository.query('SELECT review,reading FROM sync_content_deleted_schedule WHERE node_id=?').get(nodeId) as
    | { review: number; reading: number }
    | undefined
    | null;
}

export function setReviewEnabled(repository: Repository, nodeId: string, enabled: number): void {
  repository.query('UPDATE review_cards SET enabled=?,revision=revision+1 WHERE node_id=?').run(enabled, nodeId);
}

export function setReadingEnabled(repository: Repository, nodeId: string, enabled: number): void {
  repository.query('UPDATE reading_state SET enabled=?,revision=revision+1 WHERE node_id=?').run(enabled, nodeId);
}
