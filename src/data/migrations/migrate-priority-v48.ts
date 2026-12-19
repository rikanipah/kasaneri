/** 原位升级 nodes 优先度。版号、快照与其他迁移步骤仍归 D07 总装。 */
import { cardEligibilitySql } from './card-eligibility';
import type { DatabaseSync } from 'node:sqlite';

type MigrationStore = {
  readonly db: Pick<DatabaseSync, 'exec' | 'prepare'>;
  transaction<T>(run: () => T): T;
};
const constraint = 'CONSTRAINT nodes_priority_v48';
const treeIndexes = ['idx_nodes_tree_light', 'idx_nodes_tree_cover'] as const;

type LayoutReader<Sql extends string> = {
  readonly prepare: (sql: Sql) => Pick<ReturnType<DatabaseSync['prepare']>, 'get'>;
};
const legacyLayout = "SELECT sql FROM main.sqlite_schema WHERE type='table' AND name='nodes'";
export function hasLegacyPriorityLayout(db: LayoutReader<typeof legacyLayout>): boolean {
  const row = db.prepare(legacyLayout).get();
  return (
    typeof row?.sql === 'string' &&
    /priority INTEGER CHECK\(priority IS NULL OR priority BETWEEN 0 AND 9\)/i.test(row.sql)
  );
}

const ascendingLayout = "SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name='nodes' AND instr(sql,?)>0";
export function hasAscendingPriorityLayout(db: LayoutReader<typeof ascendingLayout>): boolean {
  return Boolean(db.prepare(ascendingLayout).get(constraint));
}

/** 使用主库单事务。不改版本号，不改内容日志及其哈希；旧日志在读取端映射。 */
export function migrateNodePriorityV48(store: MigrationStore): boolean {
  const { db } = store;
  return store.transaction(() => {
    if (hasAscendingPriorityLayout(db)) {
      installCardEligibility(db);
      return false;
    }
    if (Number(db.prepare('PRAGMA main.user_version').get()?.user_version) !== 47)
      throw Error('优先度迁移需要完整的 Schema 47 输入。');

    const schema = db.prepare("SELECT sql FROM main.sqlite_schema WHERE name=? AND tbl_name='nodes'");
    const journalTrigger = schema.get('sync_content_update')?.sql;
    const existingIndexes = treeIndexes.map(name => schema.get(name)?.sql);
    if (typeof journalTrigger !== 'string') throw Error('优先度迁移缺少原始内容同步触发器。');

    db.exec(`
      DROP TRIGGER IF EXISTS main.sync_content_update;
      DROP INDEX IF EXISTS main.idx_nodes_tree_light;
      DROP INDEX IF EXISTS main.idx_nodes_tree_cover;
      DROP INDEX IF EXISTS main.idx_nodes_abs_priority;
      ALTER TABLE main.nodes RENAME COLUMN priority TO priority_old;
      ALTER TABLE main.nodes ADD COLUMN priority INTEGER DEFAULT 5
        ${constraint} CHECK(priority IS NULL OR (typeof(priority)='integer' AND priority BETWEEN 0 AND 10));
      UPDATE main.nodes SET priority=CASE WHEN priority_old IS NULL THEN 5 ELSE 10-priority_old END;
      ALTER TABLE main.nodes DROP COLUMN priority_old;
      CREATE INDEX main.idx_nodes_priority_desc
        ON nodes(priority DESC,id) WHERE deleted_at IS NULL AND kind<>'folder';
    `);
    for (const index of existingIndexes) if (typeof index === 'string') db.exec(index);
    db.exec(journalTrigger);
    installCardEligibility(db);
    return true;
  });
}

// 旧版升级仅刷新物化数据。到期计数由既有增量触发器随 eligible 变化更新。
function installCardEligibility(db: MigrationStore['db']) {
  const previous = db
    .prepare("SELECT sql FROM main.sqlite_schema WHERE type='trigger' AND name='nodes_study_denorm_update'")
    .get();
  if (!previous || /study_ready|push_ready/i.test(String(previous.sql))) db.exec(cardEligibilitySql);
  db.exec(`CREATE INDEX IF NOT EXISTS main.idx_nodes_blank_number ON nodes(CAST(substr(title,6) AS INTEGER))
    WHERE deleted_at IS NULL AND kind<>'folder' AND title GLOB '空白卡片([1-9]*)'`);
}
