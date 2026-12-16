/** 快照与资料库导出包的 SQLite 校验、在线备份与同步游标重置。 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { t } from '../core/i18n';
import { BASE_LIBRARY_SCHEMA, LIBRARY_SCHEMA_VERSION } from '../core/library-schema';
import { assertLayoutV48 } from './migrations';
import { Repository } from './database';
import { assertEmptyLegacyHistory } from './snapshot-integrity';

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
    if (version === 48) assertLayoutV48(db);
    if (checkIntegrity && db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok') {
      throw Error(t('资料库完整性校验失败。'));
    }
    return version;
  } finally {
    db.close();
  }
}

/** 先固定两个文件的读视图，再异步逐页备份，整个传输过程不持有写锁。 */
export async function copySnapshotDatabase(source: string, target: string, historyTarget?: string): Promise<void> {
  const live = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  let split = false;
  try {
    const version = Number(live.prepare('PRAGMA user_version').get()?.user_version);
    split = version >= 45 && historyTarget !== undefined;
    const history = join(dirname(source), 'history.sqlite');
    const attached = historyTarget !== undefined && existsSync(history);
    if (split && !attached) throw Error(t('快照缺少历史日志库文件。'));
    if (attached) live.prepare('ATTACH DATABASE ? AS hist').run(history);
    live.exec('PRAGMA query_only=ON');
    pinSnapshot(live, source, attached, version);
    if (attached && !split) assertEmptyLegacyHistory(live);
    await backup(live, target, { rate: 256 });
    if (split && historyTarget) await backup(live, historyTarget, { source: 'hist', rate: 256 });
  } finally {
    live.close();
  }
  finishCopy(target);
  if (split && historyTarget) finishCopy(historyTarget);
}

/** 主库在两次采样之间不变时，两个读视图共同对应历史库取得读锁的时点。 */
function pinSnapshot(live: DatabaseSync, source: string, split: boolean, version: number): void {
  const observer = new DatabaseSync(source, { readOnly: true, timeout: 5000 });
  try {
    const revision = observer.prepare('PRAGMA main.data_version');
    const pinMain = live.prepare('PRAGMA main.user_version');
    const pinHistory = split ? live.prepare('SELECT name FROM hist.sqlite_schema LIMIT 1') : null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const before = revision.get()?.data_version;
      live.exec('BEGIN');
      const pinned = pinMain.get()?.user_version;
      pinHistory?.get();
      if (before === revision.get()?.data_version && pinned === version) return;
      live.exec('ROLLBACK');
    }
    throw Error(t('资料库完整性校验失败。'));
  } finally {
    observer.close();
  }
}

function finishCopy(target: string): void {
  const copy = new DatabaseSync(target);
  try {
    copy.exec('PRAGMA journal_mode=DELETE');
  } finally {
    copy.close();
  }
}

/** 旧格式先在暂存目录完成真实升级，失败时不关闭原库，也不修改快照原件。 */
export function upgradeStagedSnapshot(sqliteFile: string): boolean {
  if (readSnapshotSchemaVersion(sqliteFile) >= BASE_LIBRARY_SCHEMA) return false;
  const staged = new Repository(dirname(sqliteFile), join(dirname(dirname(sqliteFile)), 'upgrade-trash'));
  staged.close();
  return true;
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
