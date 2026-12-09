/** 将延迟排队的超长卡片同步写入 FTS5 索引，确保搜索前强一致。 */
import type { SqlCore } from './connection';

export function flushFtsDirty(sql: SqlCore): number {
  const pending = sql.query('SELECT 1 FROM fts_unindexed LIMIT 1').get();
  if (!pending) return 0;
  return sql.transaction(() => {
    const countRow = sql.query('SELECT COUNT(*) AS n FROM fts_unindexed').get();
    const count = Number(countRow?.n ?? 0);
    if (!count) return 0;
    sql
      .query(`INSERT INTO nodes_substrings(rowid,title,content,answer,id)
      SELECT n.rowid,n.title,n.content,n.answer,n.id
      FROM nodes n JOIN fts_unindexed u ON u.node_id=n.id`)
      .run();
    sql.query('DELETE FROM fts_unindexed').run();
    return count;
  });
}
