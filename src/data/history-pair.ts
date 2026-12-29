/** 在同一个 SQLite 写事务中推进两库标记。仅历史变动时更新，回滚和保存点同时撤销。 */
import { installArchiveRevision } from './archive-revision';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { t } from '../core/i18n';
import { getRustCore } from '../core/rust-core';

export function assertHistoryPair(db: DatabaseSync) {
  const main = db.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='library_generation'").get();
  const hist = db.prepare("SELECT 1 FROM hist.sqlite_schema WHERE type='table' AND name='history_generation'").get();
  if (!main && !hist) return false;
  if (
    main &&
    hist &&
    db
      .prepare(`SELECT 1 FROM main.library_generation m JOIN hist.history_generation h
 ON m.token=h.token WHERE m.id=1 AND h.id=1 AND length(m.token)=16`)
      .get()
  )
    return true;
  throw Error(t('资料库完整性校验失败，主库与算法历史库的版本不匹配，已阻止写入。'));
}

export function installHistoryPair(db: DatabaseSync) {
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN IMMEDIATE');
  try {
    if (!assertHistoryPair(db)) {
      db.exec(`CREATE TABLE main.library_generation(id INTEGER PRIMARY KEY CHECK(id=1),token BLOB NOT NULL);
 CREATE TABLE hist.history_generation(id INTEGER PRIMARY KEY CHECK(id=1),token BLOB NOT NULL);
 INSERT INTO main.library_generation VALUES(1,randomblob(16));
 INSERT INTO hist.history_generation SELECT * FROM main.library_generation;`);
    }
    // TEMP 触发器能跨附加库访问，两张标记表使用不同名称，避免未限定表名产生歧义。
    for (const table of ['review_log', 'reading_log', 'study_operations', 'anki_review_log']) {
      for (const op of ['INSERT', 'UPDATE', 'DELETE']) {
        db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS pair_${table}_${op} AFTER ${op} ON hist.${table}
 BEGIN
 UPDATE history_generation SET token=randomblob(16) WHERE id=1;
 UPDATE library_generation SET token=(SELECT token FROM history_generation WHERE id=1) WHERE id=1;
 END`);
      }
    }
    installArchiveRevision(db);
    if (own) db.exec('COMMIT');
  } catch (error) {
    if (own && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

export function inconsistentHistory(dir: string) {
  const core = getRustCore();
  if (core && typeof core.storageInconsistentHistory === 'function') {
    return core.storageInconsistentHistory(dir);
  }
  const file = join(dir, 'library.sqlite'),
    history = join(dir, 'history.sqlite');
  if (!existsSync(file)) return false;
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    if (Number(db.prepare('PRAGMA user_version').get()?.user_version) < 45) return false;
    if (!existsSync(history)) return true;
    db.prepare('ATTACH DATABASE ? AS hist').run(history);
    db.exec('PRAGMA query_only=ON; BEGIN');
    try {
      assertHistoryPair(db);
      return false;
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === t('资料库完整性校验失败，主库与算法历史库的版本不匹配，已阻止写入。')
      )
        return true;
      throw error;
    }
  } finally {
    db.close();
  }
}
