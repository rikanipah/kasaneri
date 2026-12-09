/** 只读检查快照资料库的 schema 兼容性。 */
import { t } from '../core/i18n';
import { DatabaseSync } from 'node:sqlite';
import { LIBRARY_SCHEMA_VERSION } from '../core/library-schema';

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
