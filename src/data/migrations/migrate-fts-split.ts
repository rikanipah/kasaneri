/** 将全文检索虚表迁入同目录 fts.sqlite，热库与快照不再携带膨胀的 trigram 倒排索引。 */
import type { Repository } from '../database';
import { FTS_DEFER_THRESHOLD } from '../fts-sync';

const SYNC_BACKFILL_LIMIT = 5000;

/** 确保 fts.nodes_substrings 存在并移除热库旧表与旧触发器；空库时按规模同步回填或入延迟队列。 */
export function migrateFtsSplit(repository: Repository, version: number): void {
  const hasFts = Boolean(
    repository.query("SELECT 1 FROM fts.sqlite_master WHERE type='table' AND name='nodes_substrings'").get(),
  );
  const hasMain = Boolean(
    repository.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_substrings'").get(),
  );
  const hasTriggers = Boolean(
    repository.query("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name LIKE 'nodes_substrings_%'").get(),
  );

  if (version >= 46 && hasFts && !hasMain && !hasTriggers) return;

  repository.transaction(() => {
    repository.db.exec(`
      CREATE TABLE IF NOT EXISTS fts_unindexed(node_id TEXT PRIMARY KEY) WITHOUT ROWID;
      DROP TRIGGER IF EXISTS nodes_substrings_insert;
      DROP TRIGGER IF EXISTS nodes_substrings_insert_fast;
      DROP TRIGGER IF EXISTS nodes_substrings_insert_defer;
      DROP TRIGGER IF EXISTS nodes_substrings_update;
      DROP TRIGGER IF EXISTS nodes_substrings_delete;
      DROP TABLE IF EXISTS main.nodes_substrings;
    `);

    if (!hasFts) {
      repository.db.exec(
        "CREATE VIRTUAL TABLE fts.nodes_substrings USING fts5(title,content,answer,id,tokenize='trigram');",
      );
      repository.db.exec('DELETE FROM fts_unindexed;');
      const total = Number(repository.query('SELECT COUNT(*) AS n FROM nodes').get()?.n ?? 0);
      if (total > 0 && total <= SYNC_BACKFILL_LIMIT) {
        repository
          .query(`INSERT INTO fts.nodes_substrings(rowid,title,content,answer,id)
            SELECT rowid,title,content,answer,id FROM nodes
            WHERE length(COALESCE(content,''))+length(COALESCE(answer,''))<=?`)
          .run(FTS_DEFER_THRESHOLD);
        repository
          .query(`INSERT OR IGNORE INTO fts_unindexed(node_id)
            SELECT id FROM nodes WHERE length(COALESCE(content,''))+length(COALESCE(answer,''))>?`)
          .run(FTS_DEFER_THRESHOLD);
      } else if (total > SYNC_BACKFILL_LIMIT) {
        repository.db.exec('INSERT OR IGNORE INTO fts_unindexed(node_id) SELECT id FROM nodes;');
      }
    }

    if (version < 46) repository.db.exec('PRAGMA user_version=46;');
  });
}
