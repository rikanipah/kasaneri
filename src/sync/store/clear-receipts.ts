/** 清除时只留下防重放所需的事件编号；不导出清除前的排程。 */
import type { SqlQuery } from './ops-sql';
import { localClearId } from './study-clear-sql';

export function retireCardHistory(db: SqlQuery, id: string) {
  db.query(`INSERT OR IGNORE INTO settings(key,value)
    SELECT 'clearedReviewOwner:'||event_id,json_quote(node_id) FROM review_log WHERE node_id=?`).run(id);
  // 导入的旧库和缺失流记录的历史不能只依赖正常评价时写入的编号。
  for (const [table, kind] of [
    ['review_log', 'review'],
    ['reading_log', 'reading'],
    ['study_operations', 'study'],
  ]) {
    const condition = kind === 'study' ? " AND session_id IN ('sync-schedule-v1','sync-priority-v1')" : '';
    db.query(`INSERT OR IGNORE INTO sync_op_stream(kind,event_id) SELECT ?,event_id FROM ${table} h
      WHERE node_id=? ${condition} AND NOT EXISTS (SELECT 1 FROM sync_op_stream s WHERE s.event_id=h.event_id)`).run(
      kind,
      id,
    );
  }
  // 已经收到但尚未写入的旧操作也在这次清除的观察范围内。关系和归属不参与清除。
  const pending = db
    .query(`DELETE FROM settings WHERE key GLOB 'syncPendingOp:*' AND json_valid(value)
    AND json_extract(value,'$.nodeId')=? AND json_extract(value,'$.kind') IN ('fsrs','reading','schedule')
    AND key='syncPendingOp:'||json_extract(value,'$.id') RETURNING value`)
    .all(id);
  // 首次登记快照独立于正文哈希。清除后正文仍可验证，但不再附带旧到期时间。
  db.query(`UPDATE sync_content_versions SET value=json_remove(value,'$.todoStart')
    WHERE node_id=? AND CASE WHEN json_valid(value) THEN json_type(value,'$.todoStart') END IS NOT NULL`).run(id);
  db.query('DELETE FROM settings WHERE key IN (?,?,?,?,?,?,?,?)').run(
    'todoStart:' + id,
    'todoStartUnavailable:' + id,
    'todoBeforeUpgrade:' + id,
    'todoAdjustment:' + id,
    'readingPendingGrade:' + id,
    'kindPrior:' + id,
    'kindTransition:' + id,
    'kindPointMove:' + id,
  );
  // 转型撤销使用当前连接的临时快照。清除后连同旧快照一起作废。
  if (db.query("SELECT 1 FROM temp.sqlite_schema WHERE type='table' AND name='kind_todo_undo'").get())
    db.query('DELETE FROM temp.kind_todo_undo WHERE node_id=?').run(id);
  // 制卡撤销按新卡编号保存，但快照属于来源卡。仅保留旧请求已失效的标记。
  db.query(`UPDATE settings SET value='{"cleared":true}' WHERE key GLOB 'creationUndoReading:*'
    AND CASE WHEN json_valid(value) THEN json_extract(value,'$.sourceId') END=?`).run(id);
  const conflicts = db
    .query(`DELETE FROM settings WHERE key GLOB 'syncConflictRecord:*' AND json_valid(value)
    AND json_extract(value,'$.detail.nodeId')=? AND json_extract(value,'$.detail.incoming.kind') IN ('fsrs','reading','schedule')
    RETURNING json_extract(value,'$.detail.incoming') AS value`)
    .all(id);
  for (const row of [...pending, ...conflicts]) {
    const op = JSON.parse(String(row.value));
    if (op.nodeId !== id || typeof op.id !== 'string' || !op.id) continue;
    db.query('INSERT OR IGNORE INTO sync_op_stream(kind,event_id) VALUES(?,?)').run(
      op.kind === 'fsrs' ? 'review' : op.kind === 'reading' ? 'reading' : 'study',
      op.id,
    );
  }
}

export function retiredConflict(db: SqlQuery, id: string, opId: string, localId?: string) {
  if (!id || !opId || !localClearId(db, id)) return false;
  return !!db
    .query(`SELECT 1 FROM sync_op_stream s WHERE event_id IN (?,?) AND
    ((s.kind='review' AND NOT EXISTS(SELECT 1 FROM review_log WHERE event_id=s.event_id AND node_id=?)) OR
     (s.kind='reading' AND NOT EXISTS(SELECT 1 FROM reading_log WHERE event_id=s.event_id AND node_id=?)) OR
     (s.kind='study' AND NOT EXISTS(SELECT 1 FROM study_operations WHERE event_id=s.event_id AND node_id=?))) LIMIT 1`)
    .get(opId, localId ?? null, id, id, id);
}

export function ratingObservation(db: SqlQuery, id: string, eventId: string) {
  const previous = db
    .query('SELECT event_id FROM review_log WHERE node_id=? AND undone_at IS NULL ORDER BY rowid DESC LIMIT 1')
    .get(id);
  return { cardId: id, eventId, clearId: localClearId(db, id), previous: previous?.event_id ?? null };
}

export function hasRecordedReview(db: SqlQuery, id: string, event: string) {
  return !!db.query('SELECT 1 FROM review_log WHERE node_id=? AND event_id=?').get(id, event);
}
