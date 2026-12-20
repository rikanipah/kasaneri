/** 整库包的写入屏障、本机身份隔离和快照剩余期限。仅在暂存副本中整理设置。 */
import { existsSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { t } from '../core/i18n';

export async function withBackupLock<T>(library: string, work: () => Promise<T>) {
  const main = join(library, 'library.sqlite');
  const history = join(library, 'history.sqlite');
  if (!existsSync(main)) throw Error(t('快照缺少资料库文件。'));
  if (!existsSync(history)) throw Error(t('快照缺少历史日志库文件。'));
  const lock = new DatabaseSync(main, { timeout: 3000 });
  try {
    lock.prepare('ATTACH DATABASE ? AS hist').run(history);
    // 保持两个文件的写保留锁，允许快照从另一连接读取。
    lock.exec('BEGIN IMMEDIATE');
    return await work();
  } finally {
    lock.close();
  }
}

function hasTable(db: DatabaseSync, name: string) {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
}

export function installSnapshotExpiry(db: DatabaseSync) {
  if (!db.prepare("SELECT 1 FROM pragma_table_info('local_file_snapshots') WHERE name='paused_ms'").get()) {
    db.exec('ALTER TABLE local_file_snapshots ADD COLUMN paused_ms INTEGER NOT NULL DEFAULT 0');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_local_snapshot_expiry ON local_file_snapshots(created_at + paused_ms)');
}

export function prepareArchiveCopy(file: string) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA secure_delete=ON;BEGIN IMMEDIATE');
    if (hasTable(db, 'settings')) clearMachineState(db);
    db.exec('COMMIT;VACUUM');
  } finally {
    db.close();
  }
}

function clearMachineState(db: DatabaseSync) {
  db.exec(`DELETE FROM settings WHERE key IN (
    'syncSettings','syncSecret','syncDeviceName','settingsLocalDeviceId','backupSettings',
    'localRestoreGeneration','syncContentIndexId','syncOpIndexId'
  ) OR key GLOB 'syncContentAck:*' OR key GLOB 'syncContentEditChoice:*'`);
  if (hasTable(db, 'sync_op_peer_cursor')) db.exec('DELETE FROM sync_op_peer_cursor');
  if (hasTable(db, 'local_restore_counts')) db.exec('DELETE FROM local_restore_counts');
}

/** 时点写入受快照摘要保护的数据库，避免依赖操作系统文件时间。 */
export function prepareBackupCopy(file: string, at: number, history?: string) {
  if (!history) throw Error(t('快照缺少历史日志库校验信息。'));
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE');
    clearMachineState(db);
    if (
      hasTable(db, 'local_snapshot_assets') &&
      db
        .prepare(`SELECT 1 FROM local_snapshot_assets s
        WHERE NOT EXISTS(SELECT 1 FROM assets a WHERE a.id=s.asset_id) LIMIT 1`)
        .get()
    )
      throw Error(t('附件 SHA-256 校验失败。'));
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('localBackupAt',?)").run(String(at));
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('localBackupHistory',?)").run(
      JSON.stringify(history),
    );
    db.exec('COMMIT; VACUUM');
  } finally {
    db.close();
  }
}

/** 仅对新灾备包强制校验这组信息，旧目录仍沿用原有清单。 */
export function verifyBackupPair(file: string, history: string, at: number) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const read = db.prepare('SELECT value FROM settings WHERE key=?');
    if (
      !history ||
      !Number.isSafeInteger(at) ||
      read.get('localBackupAt')?.value !== String(at) ||
      read.get('localBackupHistory')?.value !== JSON.stringify(history)
    )
      throw Error(t('备份中的资料库和学习历史不匹配。请选择同一次备份的完整文件。'));
  } finally {
    db.close();
  }
}

export function prepareIndependentLibrary(file: string, exportedAt?: number, now = Date.now()) {
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE');
    clearMachineState(db);
    const save = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)');
    save.run('syncSettings', JSON.stringify({ startEnabled: false, enabled: false, peers: [] }));
    save.run('backupSettings', JSON.stringify({ enabled: false, folder: '' }));
    save.run('syncOpIndexId', JSON.stringify(randomUUID().replaceAll('-', '').slice(0, 16)));
    save.run('syncContentIndexId', JSON.stringify(randomUUID()));
    const stamp = db.prepare("SELECT value FROM settings WHERE key='localBackupAt'").get();
    if (stamp && Number(stamp.value) !== exportedAt) throw Error(t('资料库完整性校验失败。'));
    if (exportedAt !== undefined && hasTable(db, 'local_file_snapshots')) {
      if (!Number.isSafeInteger(exportedAt) || exportedAt <= 0) throw Error(t('资料库完整性校验失败。'));
      installSnapshotExpiry(db);
      db.prepare('UPDATE local_file_snapshots SET paused_ms=paused_ms+?').run(Math.max(0, now - exportedAt));
    }
    db.exec("DELETE FROM settings WHERE key IN ('localBackupAt','localBackupHistory'); COMMIT");
  } finally {
    db.close();
  }
}
