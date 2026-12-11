/** 快照与资料库导出包的 SQLite 校验、在线备份与同步游标重置。 */
import { createHash, randomUUID } from 'node:crypto';
import { backup, DatabaseSync } from 'node:sqlite';
import { t } from '../core/i18n';
import { LIBRARY_SCHEMA_VERSION } from '../core/library-schema';

/** 只读校验快照库 schema 版本与完整性。 */
export function readSnapshotSchemaVersion(file: string, checkIntegrity = false): number {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
    if (version > LIBRARY_SCHEMA_VERSION) throw Error(t('快照来自更新版本，请先更新程序。'));
    if (
      !Number.isInteger(version) ||
      version < 1 ||
      !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='nodes'").get()
    ) {
      throw Error(t('快照缺少有效的资料库。'));
    }
    if (checkIntegrity && db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') {
      throw Error(t('资料库完整性校验失败。'));
    }
    return version;
  } finally {
    db.close();
  }
}

/** 在线只读备份单个 SQLite 库并转为 DELETE 日志模式。 */
export async function copySnapshotDatabase(source: string, target: string): Promise<void> {
  const live = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try {
    live.exec('BEGIN');
    live.prepare('SELECT 1 FROM sqlite_schema LIMIT 1').get();
    await backup(live, target);
  } finally {
    live.close();
  }
  const copy = new DatabaseSync(target);
  try {
    copy.exec('PRAGMA journal_mode=DELETE');
  } finally {
    copy.close();
  }
}

/** 快照恢复后轮换同步流标识并清空来源对端确认游标。 */
export function resetRestoredSyncCursors(sqliteFile: string): void {
  const restored = new DatabaseSync(sqliteFile);
  try {
    restored.exec('BEGIN IMMEDIATE');
    const saveSetting = restored.prepare(
      'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    );
    saveSetting.run('syncContentIndexId', JSON.stringify(randomUUID()));
    saveSetting.run('syncOpIndexId', JSON.stringify(randomUUID()));
    restored.prepare("DELETE FROM settings WHERE key GLOB 'syncContentAck:*'").run();
    if (restored.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_op_peer_cursor'").get()) {
      restored.prepare('DELETE FROM sync_op_peer_cursor').run();
    }
    restored.exec('COMMIT');
  } catch (error) {
    if (restored.isTransaction) restored.exec('ROLLBACK');
    throw error;
  } finally {
    restored.close();
  }
}

/** 导入资料库包后轮换同步操作流标识，避免与来源库共享序号空间。 */
export function rotatePackageSyncOpIndex(sqliteFile: string): void {
  const db = new DatabaseSync(sqliteFile);
  try {
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('syncOpIndexId',?)").run(
      JSON.stringify(createHash('sha256').update(randomUUID()).digest('hex').slice(0, 16)),
    );
  } catch {
  } finally {
    db.close();
  }
}
