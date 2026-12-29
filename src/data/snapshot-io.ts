/** 快照与资料库导出包的 SQLite 校验、在线备份与同步游标重置。 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import type { RestoreLine } from '../core/model';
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

// 次数只继承当前设备，避免再次恢复同一旧快照时与上次恢复后的记录混合。
function restoreLocalState(file: string) {
  if (!existsSync(file)) return { counts: [], settings: [], generation: null };
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    const counts = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='local_restore_counts'").get()
      ? db.prepare('SELECT source,uses FROM local_restore_counts').all()
      : [];
    const settings = db
      .prepare(
        "SELECT key,value FROM settings WHERE key IN ('syncSettings','syncSecret','syncDeviceName','settingsLocalDeviceId','backupSettings','archiveDayStartMinutes','snapshotHours','archiveDays','protectionCount')",
      )
      .all();
    const prior = db.prepare("SELECT value FROM settings WHERE key='localRestoreGeneration'").get();
    const generation = prior ? JSON.parse(String(prior.value)) : null;
    if (generation !== null && (typeof generation !== 'string' || !/^[a-f0-9]{64}$/.test(generation)))
      throw Error(t('资料库完整性校验失败。'));
    return { counts, settings, generation };
  } finally {
    db.close();
  }
}

// 回溯后的第一次加载也必须等用户恢复同步，旧库可能没有开关字段。
function pausedSyncSettings(value: unknown): string {
  if (typeof value === 'string') {
    try {
      const config = JSON.parse(value);
      if (config && typeof config === 'object' && !Array.isArray(config)) {
        config.startEnabled = false;
        if ('enabled' in config) config.enabled = false;
        return JSON.stringify(config);
      }
    } catch {
      // 无法识别的本机设置不应触发默认启动。
    }
  }
  return JSON.stringify({ startEnabled: false, enabled: false, peers: [] });
}

/** 快照恢复后轮换同步流标识并清空来源对端确认游标。 */
export function resetRestoredSyncCursors(
  sqliteFile: string,
  live: string,
  source: string,
  incoming?: RestoreLine,
): RestoreLine {
  const restored = new DatabaseSync(sqliteFile);
  try {
    restored.exec('BEGIN IMMEDIATE');
    const saveSetting = restored.prepare(
      'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
    );
    // 离线端可能漏掉中间多次回溯。保留已使用的代次，避免下一次手动回溯重用旧编号。
    const distributed = incoming ? restored.prepare('SELECT source,uses FROM local_restore_counts').all() : [];
    restored.exec(
      'DROP TABLE IF EXISTS local_restore_counts; CREATE TABLE local_restore_counts(source TEXT PRIMARY KEY,uses INTEGER NOT NULL)',
    );
    const remember = restored.prepare('INSERT INTO local_restore_counts VALUES(?,?)');
    // 只继承本机连接、设备名、设置设备标识和备份位置，避免把来源电脑的配置带到接收端。
    restored.exec(
      "DELETE FROM settings WHERE key IN ('syncSettings','syncSecret','syncDeviceName','settingsLocalDeviceId','backupSettings','archiveDayStartMinutes','snapshotHours','archiveDays','protectionCount')",
    );
    let readable = true;
    let local;
    try {
      local = restoreLocalState(live);
    } catch {
      // 旧库无法读取时隔离同步，不能把未知历史当作首次导入。
      readable = false;
    }
    if (local) {
      for (const row of local.counts) remember.run(row.source, row.uses);
      for (const row of local.settings) {
        if (row.key !== 'syncSettings') saveSetting.run(row.key, row.value);
      }
    }
    saveSetting.run('syncSettings', pausedSyncSettings(local?.settings.find(row => row.key === 'syncSettings')?.value));
    if (!readable || !existsSync(live)) {
      saveSetting.run('backupSettings', JSON.stringify({ enabled: false }));
    }
    const parent = local?.generation ?? null;
    if (incoming) {
      if (
        !readable ||
        !incoming.parents.includes(parent) ||
        incoming.generation === parent ||
        !Number.isSafeInteger(incoming.uses) ||
        incoming.uses < 1 ||
        !/^[a-f0-9]{64}$/.test(incoming.source)
      )
        throw Error(t('资料库完整性校验失败。'));
      source = incoming.source;
    }
    const prior = Number(
      restored.prepare('SELECT uses FROM local_restore_counts WHERE source=?').get(source)?.uses ?? 0,
    );
    const uses = incoming?.uses ?? prior + 1;
    const generation = createHash('sha256')
      .update(readable ? source + ':' + uses : randomUUID())
      .digest('hex');
    if (incoming && (generation !== incoming.generation || uses <= prior)) throw Error(t('资料库完整性校验失败。'));
    const merge = restored.prepare(
      'INSERT INTO local_restore_counts VALUES(?,?) ON CONFLICT(source) DO UPDATE SET uses=max(uses,excluded.uses)',
    );
    for (const row of distributed) {
      if (
        typeof row.source !== 'string' ||
        !/^[a-f0-9]{64}$/.test(row.source) ||
        typeof row.uses !== 'number' ||
        !Number.isSafeInteger(row.uses) ||
        row.uses < 1
      )
        throw Error(t('资料库完整性校验失败。'));
      merge.run(row.source, row.uses);
    }
    merge.run(source, uses);
    saveSetting.run('localRestoreGeneration', JSON.stringify(generation));
    saveSetting.run('syncContentIndexId', JSON.stringify(randomUUID()));
    saveSetting.run('syncOpIndexId', JSON.stringify(randomUUID()));
    restored.prepare("DELETE FROM settings WHERE key GLOB 'syncContentAck:*'").run();
    if (restored.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sync_op_peer_cursor'").get()) {
      restored.prepare('DELETE FROM sync_op_peer_cursor').run();
    }
    restored.exec('COMMIT');
    return incoming ?? { generation, source, uses, parents: readable ? [parent] : [] };
  } catch (error) {
    if (restored.isTransaction) restored.exec('ROLLBACK');
    throw error;
  } finally {
    restored.close();
  }
}

/** 仅用于资料库包的暂存副本。异机的选择不能充当本机人工裁决。 */
export function omitPackageEditChoices(sqliteFile: string): void {
  const db = new DatabaseSync(sqliteFile);
  try {
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='settings'").get())
      db.prepare("DELETE FROM settings WHERE key GLOB 'syncContentEditChoice:*'").run();
  } finally {
    db.close();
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

/** 仅清理用于分发的快照副本，连接配置和设备身份不随快照发送。 */
export function prepareDistributedCopy(file: string) {
  const db = new DatabaseSync(file);
  try {
    // 安卓便携包转换出的新库尚未经历桌面回溯。只在分发副本补齐空表，保留已有代次。
    db.exec('CREATE TABLE IF NOT EXISTS local_restore_counts(source TEXT PRIMARY KEY,uses INTEGER NOT NULL)');
    db.exec(
      "DELETE FROM settings WHERE key IN ('syncSettings','syncSecret','syncDeviceName','settingsLocalDeviceId','backupSettings','archiveDayStartMinutes','snapshotHours','archiveDays','protectionCount','localRestoreGeneration') OR key GLOB 'syncContentEditChoice:*'; VACUUM",
    );
  } finally {
    db.close();
  }
}
