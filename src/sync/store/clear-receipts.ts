/** 清除时只留下防重放所需的事件编号；不导出清除前的排程。 */
import type { StatementSync } from 'node:sqlite';
import type { SelectReader, WriteStatement } from './ops-sql';
import { localClearId } from './study-clear-sql';

const ownerSql = `INSERT OR IGNORE INTO settings(key,value)
    SELECT 'clearedReviewOwner:'||event_id,json_quote(node_id) FROM review_log WHERE node_id=?`;
const streamSql = (table: 'review_log' | 'reading_log' | 'study_operations') => {
  const condition = table === 'study_operations' ? " AND session_id IN ('sync-schedule-v1','sync-priority-v1')" : '';
  return `INSERT OR IGNORE INTO sync_op_stream(kind,event_id) SELECT ?,event_id FROM ${table} h
      WHERE node_id=? ${condition} AND NOT EXISTS (SELECT 1 FROM sync_op_stream s WHERE s.event_id=h.event_id)` as const;
};
const pendingSql = `DELETE FROM settings WHERE key GLOB 'syncPendingOp:*' AND json_valid(value)
    AND json_extract(value,'$.nodeId')=? AND json_extract(value,'$.kind') IN ('fsrs','reading','schedule')
    AND key='syncPendingOp:'||json_extract(value,'$.id') RETURNING value`;
const contentSql = `UPDATE sync_content_versions SET value=json_remove(value,'$.todoStart')
    WHERE node_id=? AND CASE WHEN json_valid(value) THEN json_type(value,'$.todoStart') END IS NOT NULL`;
const settingsSql = 'DELETE FROM settings WHERE key IN (?,?,?,?,?,?,?,?)';
const undoTableSql = "SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name='kind_todo_undo'";
const undoSql = 'DELETE FROM temp.kind_todo_undo WHERE node_id=?';
const creationSql = `UPDATE settings SET value='{"cleared":true}' WHERE key GLOB 'creationUndoReading:*'
    AND CASE WHEN json_valid(value) THEN json_extract(value,'$.sourceId') END=?`;
const conflictsSql = `DELETE FROM settings WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value)
    AND json_extract(value,'$.detail.nodeId')=? AND json_extract(value,'$.detail.incoming.kind') IN ('fsrs','reading','schedule')
    RETURNING json_extract(value,'$.detail.incoming') AS value`;
const discardSql = 'INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES(?,?)';

// 归档时只删除本卡的八种附加状态，不能传入其他设置键。
type Retirement = WriteStatement<
  | typeof ownerSql
  | ReturnType<typeof streamSql>
  | typeof contentSql
  | typeof undoSql
  | typeof creationSql
  | typeof discardSql
> &
  SelectReader<typeof undoTableSql, 'get'> & {
    query(sql: typeof pendingSql | typeof conflictsSql): Pick<StatementSync, 'all'>;
    query(sql: typeof settingsSql): {
      run(
        start: `todoStart:${string}`,
        unavailable: `todoStartUnavailable:${string}`,
        prior: `todoBeforeUpgrade:${string}`,
        adjustment: `todoAdjustment:${string}`,
        pending: `readingPendingGrade:${string}`,
        kind: `kindPrior:${string}`,
        transition: `kindTransition:${string}`,
        point: `kindPointMove:${string}`,
      ): void;
    };
  };
export function retireCardHistory(db: Retirement, id: string) {
  db.query(ownerSql).run(id);
  // 导入的旧库和缺失流记录的历史不能只依赖正常评价时写入的编号。
  for (const [table, kind] of [
    ['review_log', 'review'],
    ['reading_log', 'reading'],
    ['study_operations', 'study'],
  ] as const) {
    db.query(streamSql(table)).run(kind, id);
  }
  // 已经收到但尚未写入的旧操作也在这次清除的观察范围内。关系和归属不参与清除。
  const pending = db.query(pendingSql).all(id);
  // 首次登记快照独立于正文哈希。清除后正文仍可验证，但不再附带旧到期时间。
  db.query(contentSql).run(id);
  db.query(settingsSql).run(
    `todoStart:${id}`,
    `todoStartUnavailable:${id}`,
    `todoBeforeUpgrade:${id}`,
    `todoAdjustment:${id}`,
    `readingPendingGrade:${id}`,
    `kindPrior:${id}`,
    `kindTransition:${id}`,
    `kindPointMove:${id}`,
  );
  // 转型撤销使用当前连接的临时快照。清除后连同旧快照一起作废。
  if (db.query(undoTableSql).get()) db.query(undoSql).run(id);
  // 制卡撤销按新卡编号保存，但快照属于来源卡。仅保留旧请求已失效的标记。
  db.query(creationSql).run(id);
  const conflicts = db.query(conflictsSql).all(id);
  for (const row of [...pending, ...conflicts]) {
    const op = JSON.parse(String(row.value));
    if (op.nodeId !== id || typeof op.id !== 'string' || !op.id) continue;
    db.query(discardSql).run(op.kind === 'fsrs' ? 'review' : op.kind === 'reading' ? 'reading' : 'study', op.id);
  }
}

const retiredConflictSql = `SELECT 1 FROM sync_op_stream s WHERE event_id IN (?,?) AND
    ((s.kind='review' AND NOT EXISTS(SELECT 1 FROM review_log WHERE event_id=s.event_id AND node_id=?)) OR
     (s.kind='reading' AND NOT EXISTS(SELECT 1 FROM reading_log WHERE event_id=s.event_id AND node_id=?)) OR
     (s.kind='study' AND NOT EXISTS(SELECT 1 FROM study_operations WHERE event_id=s.event_id AND node_id=?))) LIMIT 1`;
export function retiredConflict(
  db: SelectReader<typeof retiredConflictSql, 'get'> & Parameters<typeof localClearId>[0],
  id: string,
  opId: string,
  localId?: string,
) {
  if (!id || !opId || !localClearId(db, id)) return false;
  return !!db.query(retiredConflictSql).get(opId, localId ?? null, id, id, id);
}

const ratingObservationSql =
  'SELECT event_id FROM review_log WHERE node_id=? AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1';
export function ratingObservation(
  db: SelectReader<typeof ratingObservationSql, 'get'> & Parameters<typeof localClearId>[0],
  id: string,
  eventId: string,
) {
  const previous = db.query(ratingObservationSql).get(id);
  return { cardId: id, eventId, clearId: localClearId(db, id), previous: previous?.event_id ?? null };
}

const hasRecordedReviewSql = 'SELECT 1 FROM review_log WHERE node_id=? AND event_id=?';
export function hasRecordedReview(db: SelectReader<typeof hasRecordedReviewSql, 'get'>, id: string, event: string) {
  return !!db.query(hasRecordedReviewSql).get(id, event);
}
