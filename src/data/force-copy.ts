/** 只整理已存档的暂存副本，普通编辑、源库和原存档不在这里改写。 */
import { DatabaseSync } from 'node:sqlite';
import { lstatSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { t } from '../core/i18n';

export function resetForceConflicts(file: string) {
  const db = new DatabaseSync(file);
  try {
    // 当前采用的阅读点在 cardReadingPoints 中。旧分支保留在覆盖前存档，重连时从当前点重建同步历史。
    db.exec(`PRAGMA secure_delete=ON;BEGIN IMMEDIATE;
 DELETE FROM settings WHERE key GLOB 'syncConflictRecord:*' OR key GLOB 'settingsSyncConflict:*'
 OR key GLOB 'syncPointHistoryV1:*'
 OR key GLOB 'syncContentEditChoice:*' OR key GLOB 'syncContentAck:*';
 DELETE FROM sync_content_local;
 DELETE FROM sync_content_pending;
 DELETE FROM sync_content_peer_seq;
 DELETE FROM sync_content_versions;
 INSERT OR IGNORE INTO sync_content_dirty SELECT id FROM nodes;
 COMMIT;`);
  } finally {
    db.close();
  }
}

export function stripLocalHistory(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA secure_delete=ON;BEGIN IMMEDIATE');
    const paths = db
      .prepare(`SELECT DISTINCT relative_path FROM assets WHERE id IN
 (SELECT asset_id FROM local_snapshot_assets EXCEPT SELECT asset_id FROM node_assets)`)
      .all();
    db.exec(`DELETE FROM assets WHERE id IN
 (SELECT asset_id FROM local_snapshot_assets EXCEPT SELECT asset_id FROM node_assets);
 DELETE FROM local_snapshot_assets;
 DELETE FROM local_file_snapshots;
 DELETE FROM settings WHERE key='localArchiveHead';
 COMMIT;VACUUM`);
    for (const row of paths) {
      if (db.prepare('SELECT 1 FROM assets WHERE relative_path=?').get(row.relative_path)) continue;
      const parts = String(row.relative_path).split(/[\\/]/);
      let path = join(dirname(file), 'assets');
      if (!lstatSync(path).isDirectory()) throw Error(t('附件路径无效。'));
      for (const [index, part] of parts.entries()) {
        if (!part || /[. ]$|[:<>?"*|]/.test(part)) throw Error(t('附件路径无效。'));
        path = join(path, part);
        const stat = lstatSync(path);
        if (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()) throw Error(t('附件路径无效。'));
      }
      unlinkSync(path);
    }
  } finally {
    db.close();
  }
}
