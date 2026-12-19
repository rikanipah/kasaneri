/** 同步顽固卡标签与暂停状态，分开授权标签、复习开关和阅读进度写入。 */
import type { WriteStatement } from './ops-sql';

const setReviewCardEnabledSql = 'UPDATE review_cards SET enabled=?,revision=revision+1 WHERE node_id=?';
export function setReviewCardEnabled(
  db: WriteStatement<typeof setReviewCardEnabledSql>,
  nodeId: string,
  enabled: number,
): void {
  db.query(setReviewCardEnabledSql).run(enabled, nodeId);
}

const setReadingStateEnabledSql = 'UPDATE reading_state SET enabled=?,due_at=?,revision=revision+1 WHERE node_id=?';
export function setReadingStateEnabled(
  db: WriteStatement<typeof setReadingStateEnabledSql>,
  nodeId: string,
  enabled: number,
  dueAt: number,
): void {
  db.query(setReadingStateEnabledSql).run(enabled, dueAt, nodeId);
}

const updateReadingProgressSql = 'UPDATE reading_state SET interval_ms=?,reps=?,last_read_at=? WHERE node_id=?';
export function updateReadingProgress(
  db: WriteStatement<typeof updateReadingProgressSql>,
  nodeId: string,
  intervalMs: number,
  reps: number,
  lastReadAt: number | null,
): void {
  db.query(updateReadingProgressSql).run(intervalMs, reps, lastReadAt, nodeId);
}

const insertTagSql = 'INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)';
const removeTagSql = 'DELETE FROM node_tags WHERE node_id=? AND tag=?';
export function setNodeTag(
  db: WriteStatement<typeof insertTagSql | typeof removeTagSql>,
  id: string,
  name: string,
  on: boolean | undefined,
): void {
  if (on === undefined) return;
  if (on) db.query(insertTagSql).run(id, name);
  else db.query(removeTagSql).run(id, name);
}
