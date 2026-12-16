/** 启动期间独占升级。快照由应用层写入和复核，提交后重开以刷新列布局。 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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
  // 更早的旧库需先经过原有版本链，必须先保存原版文件。
  let backup = initial > 0 && initial < 47 ? await createBackup() : null;
  const db = new Repository(dir, trashDir);
  try {
    if (db.query('PRAGMA main.user_version').get()?.user_version === 48) return { repository: db, backup: null };
    db.db.exec('BEGIN IMMEDIATE');
    try {
      const version = db.query('PRAGMA main.user_version').get()?.user_version;
      if (version !== 48) {
        if (initial === 47) backup = await createBackup();
        if (initial > 0 && !backup) throw Error('缺少升级前快照。');
        if (!initial && db.query('SELECT 1 FROM nodes LIMIT 1').get()) throw Error('新库已有内容，请重新打开以备份。');
        upgradeV48(db, now);
      }
      db.db.exec('COMMIT');
    } catch (error) {
      if (db.db.isTransaction) db.db.exec('ROLLBACK');
      throw error;
    }
  } catch (error) {
    db.close();
    throw error;
  }
  db.close();
  return { repository: new Repository(dir, trashDir), backup };
}
