/** 单卡正文与答案的本地滚动历史，随原写入提交或回滚，不进入同步事件。 */
import { projectStoredDocuments, readDocuments, type StoredDocuments } from '../../content/document';
import { t } from '../../core/i18n';
import type { SaveInput } from '../../core/model';
import { extractNodeAssetIds, type AssetRepository } from './asset-repo';
import type { SqlCore } from '../connection';
import { installSnapshotExpiry } from '../backup-state';

const durationSql =
  "COALESCE((SELECT CAST(value AS INTEGER) FROM settings WHERE key='snapshotHours' AND value=CAST(CAST(value AS INTEGER) AS TEXT) AND CAST(value AS INTEGER) BETWEEN 1 AND 87600),24)*3600000";
function duration(sql: SqlCore) {
  return Number(sql.query(`SELECT ${durationSql} AS ms`).get()?.ms);
}

export type Selection = { id: string; nodeId: string; revision: number };
type Item = Selection & { title: string; createdAt: number; preview: string };

// 触发器仅属于本连接。先在原节点更新前保留旧字段和引用，再由正常保存路径替换当前引用。
export function installSnapshots(sql: SqlCore) {
  sql.db.exec(`
    CREATE TABLE IF NOT EXISTS local_file_snapshots(
      id TEXT PRIMARY KEY,node_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      title TEXT NOT NULL,kind TEXT NOT NULL,created_at INTEGER NOT NULL,
      content TEXT NOT NULL,answer TEXT NOT NULL,content_objects TEXT NOT NULL,answer_objects TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_local_snapshot_time ON local_file_snapshots(created_at);
    CREATE INDEX IF NOT EXISTS idx_local_snapshot_card ON local_file_snapshots(node_id);
    CREATE TABLE IF NOT EXISTS local_snapshot_assets(
      snapshot_id TEXT NOT NULL REFERENCES local_file_snapshots(id) ON DELETE CASCADE,
      asset_id TEXT NOT NULL,PRIMARY KEY(snapshot_id,asset_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS idx_local_snapshot_assets_asset ON local_snapshot_assets(asset_id);
  `);
  installSnapshotExpiry(sql.db);
  sql.db.exec(`
    CREATE TEMP TRIGGER IF NOT EXISTS local_snapshot_refs AFTER INSERT ON main.local_file_snapshots
    BEGIN
      INSERT INTO local_snapshot_assets(snapshot_id,asset_id)
        SELECT NEW.id,asset_id FROM node_assets WHERE node_id=NEW.node_id;
    END;
    CREATE TEMP TRIGGER IF NOT EXISTS local_snapshot_capture
    BEFORE UPDATE OF content,answer,content_objects,answer_objects ON main.nodes
    WHEN OLD.kind!='folder' AND OLD.deleted_at IS NULL AND NEW.deleted_at IS NULL AND
      (OLD.content IS NOT NEW.content OR OLD.answer IS NOT NEW.answer OR
       OLD.content_objects IS NOT NEW.content_objects OR OLD.answer_objects IS NOT NEW.answer_objects)
    BEGIN
      DELETE FROM local_file_snapshots WHERE created_at + paused_ms<=CAST(round(unixepoch('subsec')*1000) AS INTEGER)-${durationSql};
      INSERT INTO local_file_snapshots(id,node_id,title,kind,created_at,content,answer,content_objects,answer_objects)
        VALUES(lower(hex(randomblob(16))),OLD.id,OLD.title,OLD.kind,CAST(round(unixepoch('subsec')*1000) AS INTEGER),
        OLD.content,OLD.answer,OLD.content_objects,OLD.answer_objects);
    END;
  `);
  expire(sql);
}

function expire(sql: SqlCore) {
  const cutoff = Date.now() - duration(sql);
  if (sql.query('SELECT 1 FROM local_file_snapshots WHERE created_at + paused_ms<=? LIMIT 1').get(cutoff))
    sql.query('DELETE FROM local_file_snapshots WHERE created_at + paused_ms<=?').run(cutoff);
}

export function listSnapshots(sql: SqlCore, limit = -1): Item[] {
  expire(sql);
  return sql
    .query(`SELECT s.id,s.node_id AS nodeId,n.revision,s.title,s.created_at AS createdAt,
    substr(s.content,1,100) AS preview FROM local_file_snapshots s JOIN nodes n ON n.id=s.node_id
    WHERE n.deleted_at IS NULL AND n.kind=s.kind AND s.created_at + s.paused_ms>?
    ORDER BY s.created_at DESC,s.rowid DESC LIMIT ?`)
    .all(Date.now() - duration(sql), limit) as Item[];
}

function selectedSnapshot(sql: SqlCore, { id, nodeId, revision }: Selection) {
  const row = sql
    .query(`SELECT s.content,s.answer,s.content_objects,s.answer_objects,
      n.content AS live_content,n.answer AS live_answer,n.content_objects AS live_content_objects,n.answer_objects AS live_answer_objects
      FROM local_file_snapshots s JOIN nodes n ON n.id=s.node_id
      WHERE s.id=? AND s.node_id=? AND n.revision=? AND s.created_at + s.paused_ms>? AND n.deleted_at IS NULL AND n.kind=s.kind`)
    .get(id, nodeId, revision, Date.now() - duration(sql)) as
    | (StoredDocuments & {
        live_content: string;
        live_answer: string;
        live_content_objects: string;
        live_answer_objects: string;
      })
    | undefined;
  if (!row) throw Error(t('预览已失效，请重新预览。'));
  const live = {
    content: row.live_content,
    answer: row.live_answer,
    content_objects: row.live_content_objects,
    answer_objects: row.live_answer_objects,
  };
  const same =
    row.content === live.content &&
    row.answer === live.answer &&
    row.content_objects === live.content_objects &&
    row.answer_objects === live.answer_objects;
  return { row, live, same };
}

export function compareFileSnapshot(sql: SqlCore, selection: Selection) {
  const { row, live, same } = selectedSnapshot(sql, selection);
  return { current: projectStoredDocuments(live), selected: projectStoredDocuments(row), same };
}

export function restoreSnapshot(
  sql: SqlCore,
  selection: Selection,
  save: (input: SaveInput) => unknown,
  assets: Pick<AssetRepository, 'verifySnapshotAsset'>,
) {
  return sql.transaction(() => {
    const { nodeId, revision } = selection;
    const { row, same } = selectedSnapshot(sql, selection);
    if (same) return { changed: false };
    for (const assetId of extractNodeAssetIds(row.content, row.answer, row.content_objects, row.answer_objects))
      assets.verifySnapshotAsset(assetId);
    save({ id: nodeId, revision, content: row.content, answer: row.answer, documents: readDocuments(row) });
    return { changed: true };
  });
}
