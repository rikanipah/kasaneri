/** 搁置截止按发送端事实同步。先后顺序取已存事件，不另建可漂移的水位。 */
import type { SqlQuery } from './ops-sql';

export function readBurialDeadline(db: SqlQuery, id: string): number {
  return Number(db.query('SELECT buried_until FROM reading_state WHERE node_id=?').get(id)?.buried_until ?? 0);
}

export function writeBurialDeadline(db: SqlQuery, id: string, until: number): void {
  for (const table of ['reading_state', 'review_cards']) {
    db.query(`UPDATE ${table} SET buried_until=?,revision=revision+1 WHERE node_id=? AND buried_until<>?`).run(
      until,
      id,
      until,
    );
  }
}

export function lastBurialChange(db: SqlQuery, id: string, at: number, includeUndo = false) {
  return db
    .query(`SELECT reviewed_at AS at,event_id AS id,
    json_extract(json_extract(after_state,'$.details'),'$.burialOrder') AS ordinal
    FROM study_operations WHERE node_id=? AND reviewed_at>=? AND session_id='sync-schedule-v1'
    AND json_valid(after_state) AND json_valid(json_extract(after_state,'$.details'))
    AND (?=1 OR (undone_at IS NULL AND json_extract(json_extract(after_state,'$.details'),'$.undoScheduleId') IS NULL))
    AND ordinal IS NOT NULL ORDER BY reviewed_at DESC,ordinal DESC,event_id DESC LIMIT 1`)
    .get(id, at, Number(includeUndo)) as { at: number; id: string; ordinal: number } | undefined;
}
