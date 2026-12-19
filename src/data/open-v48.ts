/** 启动期间独占升级。快照由应用层写入和复核，提交后重开以刷新列布局。 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { SqlCore } from './connection';
import { Repository } from './database';
import { upgradeV48 } from './migrations';
import { readSnapshotSchemaVersion } from './snapshot-io';

export async function openWithBackupV48(
  dir: string,
  createBackup: () => Promise<string>,
  now: number,
  trashDir?: string,
) {
  if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime())) throw Error('资料库升级时间无效。');
  const file = join(dir, 'library.sqlite');
  const initial = existsSync(file) ? readSnapshotSchemaVersion(file) : 0;
  if (
    !initial &&
    ['history.sqlite', 'library.sqlite-wal', 'library.sqlite-shm', 'assets', 'fts.sqlite'].some(name =>
      existsSync(join(dir, name)),
    )
  )
    throw Error('资料库主文件缺失，已停止初始化。');
  if (initial === 48) return { repository: new Repository(dir, trashDir), backup: null };

  // 旧版链先保存原版文件。47 版须先锁定主库和历史库，再备份，最后才允许构造时的回填。
  let backup = initial > 0 && initial < 47 ? await createBackup() : null;
  const connection = initial === 47 ? new SqlCore(dir) : new Repository(dir, trashDir);
  try {
    connection.db.exec('BEGIN IMMEDIATE');
    const version = connection.query('PRAGMA main.user_version').get()?.user_version;
    if (version !== 48) {
      if (connection instanceof SqlCore) backup = await createBackup();
      if (initial > 0 && !backup) throw Error('缺少升级前快照。');
      if (!initial && connection.query('SELECT 1 FROM nodes LIMIT 1').get())
        throw Error('新库已有内容，请重新打开以备份。');
      const repository = connection instanceof SqlCore ? new Repository(connection, trashDir) : connection;
      upgradeV48(repository, now);
    }
    connection.db.exec('COMMIT');
  } catch (error) {
    if (connection.db.isTransaction) connection.db.exec('ROLLBACK');
    throw error;
  } finally {
    connection.close();
  }
  return { repository: new Repository(dir, trashDir), backup };
}
