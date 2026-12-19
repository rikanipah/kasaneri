/** 搁置截止按发送端事实同步。先后顺序取已存事件，不另建可漂移的水位。 */
import type { SelectReader, WriteStatement } from './ops-sql';

const readBurialDeadlineSql = 'SELECT buried_until FROM reading_state WHERE node_id=?';
export function readBurialDeadline(db: SelectReader<typeof readBurialDeadlineSql, 'get'>, id: string): number {
  return Number(db.query(readBurialDeadlineSql).get(id)?.buried_until ?? 0);
}

const deadlines = [
  'UPDATE reading_state SET buried_until=?,revision=revision+1 WHERE node_id=? AND buried_until<>?',
  'UPDATE review_cards SET buried_until=?,revision=revision+1 WHERE node_id=? AND buried_until<>?',
] as const;
export function writeBurialDeadline(db: WriteStatement<(typeof deadlines)[number]>, id: string, until: number): void {
  for (const sql of deadlines) db.query(sql).run(until, id, until);
}

const lastBurialChangeSql = `SELECT reviewed_at AS at,event_id AS id,
    json_extract(json_extract(after_state,'$.details'),'$.burialOrder') AS ordinal
    FROM study_operations WHERE node_id=? AND reviewed_at>=? AND session_id='sync-schedule-v1'
    AND json_valid(after_state) AND json_valid(json_extract(after_state,'$.details'))
    AND (?=1 OR (undone_at IS NULL AND json_extract(json_extract(after_state,'$.details'),'$.undoScheduleId') IS NULL))
    AND ordinal IS NOT NULL ORDER BY reviewed_at DESC,ordinal DESC,event_id DESC LIMIT 1`;
export function lastBurialChange(
  db: SelectReader<typeof lastBurialChangeSql, 'get'>,
  id: string,
  at: number,
  includeUndo = false,
) {
  return db.query(lastBurialChangeSql).get(id, at, Number(includeUndo)) as
    | { at: number; id: string; ordinal: number }
    | undefined;
}
