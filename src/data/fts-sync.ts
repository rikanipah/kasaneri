/** 显式维护独立 FTS5 索引与超长卡片延迟队列，确保搜索前强一致。 */
import type { SqlCore } from './connection';

const readBody = 'SELECT rowid,id,title,content,answer FROM nodes WHERE id=?';
const deleteRow = 'DELETE FROM nodes_substrings WHERE rowid=?';
const insertTitle = "INSERT INTO nodes_substrings(rowid,title,content,answer,id) VALUES(?,?,'','',?)";
const deferNode = 'INSERT OR IGNORE INTO fts_unindexed(node_id) VALUES(?)';
const finishNode = 'DELETE FROM fts_unindexed WHERE node_id=?';
const insertBody = 'INSERT INTO nodes_substrings(rowid,title,content,answer,id) VALUES(?,?,?,?,?)';
const readRowId = 'SELECT rowid FROM nodes WHERE id=?';
const hasPending = 'SELECT 1 FROM fts_unindexed LIMIT 1';
const pendingBatch = 'SELECT node_id FROM fts_unindexed LIMIT ?';
const deleteBatch = `DELETE FROM nodes_substrings WHERE rowid IN(
        SELECT n.rowid FROM nodes n WHERE n.id IN(SELECT value FROM json_each(?)))`;
const insertBatch = `INSERT INTO nodes_substrings(rowid,title,content,answer,id)
        SELECT n.rowid,n.title,n.content,n.answer,n.id
        FROM nodes n WHERE n.id IN(SELECT value FROM json_each(?))`;
const finishBatch = 'DELETE FROM fts_unindexed WHERE node_id IN(SELECT value FROM json_each(?))';
const pendingCount = 'SELECT COUNT(*) AS n FROM fts_unindexed';
const deletePending = `DELETE FROM nodes_substrings WHERE rowid IN(
      SELECT n.rowid FROM nodes n JOIN fts_unindexed u ON u.node_id=n.id)`;
const insertPending = `INSERT INTO nodes_substrings(rowid,title,content,answer,id)
      SELECT n.rowid,n.title,n.content,n.answer,n.id
      FROM nodes n JOIN fts_unindexed u ON u.node_id=n.id`;
const finishAll = 'DELETE FROM fts_unindexed';

type FtsQuery<S extends string, M extends 'get' | 'all' | 'run'> = {
  readonly query: (sql: S) => Pick<ReturnType<SqlCore['query']>, M>;
};
type IndexCleanup = FtsQuery<typeof deleteRow | typeof finishNode, 'run'>;
type IndexWriter = IndexCleanup &
  FtsQuery<typeof readBody, 'get'> &
  FtsQuery<typeof insertTitle | typeof insertBody | typeof deferNode, 'run'>;
type IndexRemover = IndexCleanup & FtsQuery<typeof readRowId, 'get'>;
type IndexFlusher = Pick<SqlCore, 'transaction'> &
  FtsQuery<typeof hasPending | typeof pendingCount, 'get'> &
  FtsQuery<typeof pendingBatch, 'all'> &
  FtsQuery<
    | typeof deleteBatch
    | typeof insertBatch
    | typeof finishBatch
    | typeof deletePending
    | typeof insertPending
    | typeof finishAll,
    'run'
  >;

export const FTS_DEFER_THRESHOLD = 1_000_000;

type FtsBodyRow = {
  rowid: number;
  id: string;
  title: string | null;
  content: string | null;
  answer: string | null;
};

/** 新增或更新节点后按 rowid 幂等刷新 FTS5：标题始终实时入索引，超长或批量导入的正文可延迟入队。 */
export function ftsIndexSync(sql: IndexWriter, nodeId: string, options?: { deferBody?: boolean }): void {
  const row = sql.query(readBody).get(nodeId) as FtsBodyRow | undefined;
  if (!row) return;
  const rowid = Number(row.rowid);
  const id = String(row.id);
  const title = String(row.title ?? '');
  const content = String(row.content ?? '');
  const answer = String(row.answer ?? '');
  sql.query(deleteRow).run(rowid);
  const defer = Boolean(options?.deferBody) || content.length + answer.length > FTS_DEFER_THRESHOLD;
  if (defer && (content.length > 0 || answer.length > 0)) {
    sql.query(insertTitle).run(rowid, title, id);
    sql.query(deferNode).run(id);
    return;
  }
  sql.query(finishNode).run(id);
  sql.query(insertBody).run(rowid, title, content, answer, id);
}

/** 彻底删除节点前调用，按 rowid 移除 FTS5 与延迟队列中的记录。 */
export function ftsIndexDelete(sql: IndexRemover, nodeId: string): void {
  const row = sql.query(readRowId).get(nodeId) as { rowid: number } | undefined;
  if (row) sql.query(deleteRow).run(Number(row.rowid));
  sql.query(finishNode).run(nodeId);
}

export function flushFtsDirty(sql: IndexFlusher, limit?: number): number {
  const pending = sql.query(hasPending).get();
  if (!pending) return 0;
  return sql.transaction(() => {
    if (limit !== undefined && limit > 0) {
      const batch = sql.query(pendingBatch).all(limit) as Array<{ node_id: string }>;
      if (!batch.length) return 0;
      const ids = JSON.stringify(batch.map(r => String(r.node_id)));
      sql.query(deleteBatch).run(ids);
      sql.query(insertBatch).run(ids);
      sql.query(finishBatch).run(ids);
      return batch.length;
    }
    const countRow = sql.query(pendingCount).get();
    const count = Number(countRow?.n ?? 0);
    if (!count) return 0;
    sql.query(deletePending).run();
    sql.query(insertPending).run();
    sql.query(finishAll).run();
    return count;
  });
}
