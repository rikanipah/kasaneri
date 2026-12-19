/** 统一切换待办、关系和重排默认值。所有变更都在同一主库事务中提交。 */
import type { Repository } from '../../core/model';
import type { DatabaseSync } from 'node:sqlite';
import { hasDirectedRelations } from '../../sync/op-reducers';
import { hasAscendingPriorityLayout, hasLegacyPriorityLayout } from './migrate-priority-v48';
import { migrateTodoAlgorithmV48 } from './migrate-todo-algorithm';
import { migrateRelationsV48 } from './migrate-relations-v48';
import { rebuildDueTotals } from './migrate-due-totals';

const receipt = 'libraryUpgradeV48';
const readReceipt = "SELECT json_extract(value,'$.at') AS at FROM settings WHERE key=?";
const missingSchema =
  'SELECT 1 FROM json_each(?) j WHERE NOT EXISTS(SELECT 1 FROM main.sqlite_schema s WHERE s.name=j.value) LIMIT 1';
const checkReceipts =
  "SELECT count(*) AS n FROM settings WHERE key IN ('todoAlgorithmV1','holdUpgradeV1') AND json_extract(value,'$.at')=?";
type LayoutSql =
  | typeof readReceipt
  | typeof missingSchema
  | typeof checkReceipts
  | Parameters<Parameters<typeof hasDirectedRelations>[0]['query']>[0];
type LayoutReader = Parameters<typeof hasAscendingPriorityLayout>[0] & {
  readonly prepare: (sql: LayoutSql) => Pick<ReturnType<DatabaseSync['prepare']>, 'get'>;
};

export function assertLayoutV48(db: LayoutReader) {
  const query = (sql: LayoutSql) => db.prepare(sql);
  const row = query(readReceipt).get(receipt);
  const required = [
    'idx_nodes_priority_desc',
    'idx_nodes_blank_number',
    'idx_review_due_day',
    'idx_reading_due_day',
    'card_relations_child',
    'sync_content_update',
    'nodes_study_denorm_update',
    'relation_upgrade_v48',
    'review_due_day_totals_insert',
    'review_due_day_totals_delete',
    'review_due_day_totals_update',
    'reading_due_day_totals_insert',
    'reading_due_day_totals_delete',
    'reading_due_day_totals_update',
  ];
  if (
    !row ||
    !Number.isSafeInteger(row.at) ||
    !hasAscendingPriorityLayout(db) ||
    !hasDirectedRelations({ query }) ||
    query(missingSchema).get(JSON.stringify(required)) ||
    query(checkReceipts).get(row.at)?.n !== 2
  )
    throw Error('资料库升级凭据或表结构不完整。');
}

function disableReschedule(db: Repository) {
  const raw = db.getSetting('studySettings');
  if (raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) throw Error('旧学习设置无效。');
  const previous = 'rescheduleOnChange' in raw ? raw.rescheduleOnChange : null;
  db.query(
    "UPDATE settings SET value=json_set(value,'$.rescheduleOnChange',json('false')) WHERE key='studySettings'",
  ).run();
  return previous;
}

export function upgradeV48(db: Repository, now: number) {
  return db.transaction(() => {
    const version = Number(db.query('PRAGMA main.user_version').get()?.user_version);
    if (version === 48) {
      assertLayoutV48(db.db);
      return false;
    }
    if (
      version !== 47 ||
      !hasLegacyPriorityLayout(db.db) ||
      hasDirectedRelations(db) ||
      db.query('SELECT 1 FROM settings WHERE key=?').get(receipt)
    )
      throw Error('资料库不是完整的旧版结构，已停止升级。');
    const previous = disableReschedule(db);
    if (!migrateTodoAlgorithmV48(db, now) || !migrateRelationsV48(db)) throw Error('资料库升级步骤未完成。');
    rebuildDueTotals(db);
    if (
      db.query('PRAGMA main.foreign_key_check').get() ||
      db.query('PRAGMA main.integrity_check(1)').get()?.integrity_check !== 'ok'
    )
      throw Error('升级后资料库完整性校验失败。');
    db.setSetting(receipt, { at: now, previousRescheduleOnChange: previous });
    assertLayoutV48(db.db);
    db.db.exec('PRAGMA main.user_version=48');
    return true;
  });
}
