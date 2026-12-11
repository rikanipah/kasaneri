/** 显式维护独立 FTS5 索引与超长卡片延迟队列，确保搜索前强一致。 */
import type { SqlCore } from './connection';

type FtsSql = Pick<SqlCore, 'query'>;

export const FTS_DEFER_THRESHOLD = 1_000_000;

/** 新增或更新节点后按 rowid 幂等刷新 FTS5：标题始终实时入索引，超长或批量导入的正文可延迟入队。 */
export function ftsIndexSync(sql: FtsSql, nodeId: string, options?: { deferBody?: boolean }): void {
  const row = sql.query('SELECT rowid,id,title,content,answer FROM nodes WHERE id=?').get(nodeId) as
    | Record<string, unknown>
    | undefined;
  if (!row) return;
  const rowid = Number(row.rowid);
  const id = String(row.id);
  const title = String(row.title ?? '');
  const content = String(row.content ?? '');
  const answer = String(row.answer ?? '');
  sql.query('DELETE FROM nodes_substrings WHERE rowid=?').run(rowid);
  const defer = Boolean(options?.deferBody) || content.length + answer.length > FTS_DEFER_THRESHOLD;
  if (defer && (content.length > 0 || answer.length > 0)) {
    sql.query("INSERT INTO nodes_substrings(rowid,title,content,answer,id) VALUES(?,?,'','',?)").run(rowid, title, id);
    sql.query('INSERT OR IGNORE INTO fts_unindexed(node_id) VALUES(?)').run(id);
    return;
  }
  sql.query('DELETE FROM fts_unindexed WHERE node_id=?').run(id);
  sql
    .query('INSERT INTO nodes_substrings(rowid,title,content,answer,id) VALUES(?,?,?,?,?)')
    .run(rowid, title, content, answer, id);
}

/** 彻底删除节点前调用，按 rowid 移除 FTS5 与延迟队列中的记录。 */
export function ftsIndexDelete(sql: FtsSql, nodeId: string): void {
  const row = sql.query('SELECT rowid FROM nodes WHERE id=?').get(nodeId) as { rowid: number } | undefined;
  if (row) sql.query('DELETE FROM nodes_substrings WHERE rowid=?').run(Number(row.rowid));
  sql.query('DELETE FROM fts_unindexed WHERE node_id=?').run(nodeId);
}

export function flushFtsDirty(sql: SqlCore, limit?: number): number {
  const pending = sql.query('SELECT 1 FROM fts_unindexed LIMIT 1').get();
  if (!pending) return 0;
  return sql.transaction(() => {
    if (limit !== undefined && limit > 0) {
      const batch = sql.query('SELECT node_id FROM fts_unindexed LIMIT ?').all(limit) as Array<{ node_id: string }>;
      if (!batch.length) return 0;
      const ids = JSON.stringify(batch.map(r => String(r.node_id)));
      sql
        .query(`DELETE FROM nodes_substrings WHERE rowid IN(
        SELECT n.rowid FROM nodes n WHERE n.id IN(SELECT value FROM json_each(?)))`)
        .run(ids);
      sql
        .query(`INSERT INTO nodes_substrings(rowid,title,content,answer,id)
        SELECT n.rowid,n.title,n.content,n.answer,n.id
        FROM nodes n WHERE n.id IN(SELECT value FROM json_each(?))`)
        .run(ids);
      sql.query('DELETE FROM fts_unindexed WHERE node_id IN(SELECT value FROM json_each(?))').run(ids);
      return batch.length;
    }
    const countRow = sql.query('SELECT COUNT(*) AS n FROM fts_unindexed').get();
    const count = Number(countRow?.n ?? 0);
    if (!count) return 0;
    sql
      .query(`DELETE FROM nodes_substrings WHERE rowid IN(
      SELECT n.rowid FROM nodes n JOIN fts_unindexed u ON u.node_id=n.id)`)
      .run();
    sql
      .query(`INSERT INTO nodes_substrings(rowid,title,content,answer,id)
      SELECT n.rowid,n.title,n.content,n.answer,n.id
      FROM nodes n JOIN fts_unindexed u ON u.node_id=n.id`)
      .run();
    sql.query('DELETE FROM fts_unindexed').run();
    return count;
  });
}
