/** 清除水位存储：按卡片记录不可逆清除标识，供旧请求、撤销与批量回写校验。 */
import { t } from '../../core/i18n';
import type { SqlQuery } from './ops-sql';

/** 清除记录专用会话：与排程同步会话隔离，不进入同步事件流。 */
export const studyClearSession = 'study-clear-v1';
/** 清除记录的事件编号前缀：不与排程变更（schedule:）混用，避免被同步收集器读取。 */
export const studyClearPrefix = 'clear:';

/** 读取卡片最近一次清除算法数据的时间戳；从未清除过返回 0。 */
export function readCardClearWatermark(db: SqlQuery, nodeId: string): number {
  const row = db
    .query('SELECT MAX(reviewed_at) AS at FROM study_operations WHERE node_id=? AND session_id=?')
    .get(nodeId, studyClearSession) as { at?: unknown } | undefined;
  const at = Number(row?.at ?? 0);
  return Number.isFinite(at) && at > 0 ? at : 0;
}

/** 流中的唯一编号证明该事件已收录，不能以流序号推断先后。仍在本卡日志内的评价保留撤销通路。 */
export function isClearedReplay(db: SqlQuery, id: string, eventId: string, kind: 'fsrs' | 'reading' | 'schedule'): boolean {
  const streamKind = kind === 'fsrs' ? 'review' : kind === 'schedule' ? 'study' : 'reading';
  if (!db.query('SELECT 1 FROM sync_op_stream WHERE event_id=? AND kind=?').get(eventId, streamKind)) return false;
  if (!localClearId(db, id)) return false;
  if (kind === 'schedule') return true;
  const table = kind === 'fsrs' ? 'review_log' : 'reading_log';
  return !db.query(`SELECT 1 FROM ${table} WHERE event_id=? AND node_id=?`).get(eventId, id);
}

/** 本机撤销使用当前清除事件身份，墙钟回拨不会改变操作所属的清除周期。 */
export function localClearId(db: SqlQuery, id: string): string | null {
  const row = db.query('SELECT event_id FROM study_operations WHERE node_id=? AND session_id=? ORDER BY rowid DESC LIMIT 1')
    .get(id, studyClearSession) as { event_id: string } | undefined;
  return row?.event_id ?? null;
}

/** 只读取本机写入的外层标记；收到的同步负载只包含内部排程和详情。 */
export function localScheduleEvent(db: SqlQuery, id: string, eventId: string) {
  return db.query(`SELECT before_state,after_state,undone_at,
    EXISTS(SELECT 1 FROM study_operations n WHERE n.node_id=s.node_id AND n.rowid>s.rowid
      AND n.undone_at IS NULL AND json_extract(n.after_state,'$.compensation') IS NOT 1
      AND (json_extract(s.after_state,'$.localGroup') IS NULL OR
           json_extract(n.after_state,'$.localGroup') IS NOT json_extract(s.after_state,'$.localGroup'))) AS newer
    FROM study_operations s WHERE event_id=? AND node_id=? AND kind='schedule'`)
    .get(eventId, id) as { before_state: string; after_state: string; undone_at: number | null; newer: number } | undefined;
}

/** 复习与待办评价仅允许本地日志中仍存在且未撤销的操作。 */
export function assertOperationAfterClear(db: SqlQuery, id: string, eventId: string): void {
  const clear = localClearId(db, id);
  if (!clear) return;
  const row = db.query("SELECT after_state FROM study_operations WHERE event_id=? AND node_id=? AND kind<>'schedule' AND undone_at IS NULL")
    .get(eventId, id) as { after_state: string } | undefined;
  if (!row || JSON.parse(row.after_state)._localClear !== clear) throw Error(t('卡片已清除算法数据，旧请求已失效。'));
}

/** 同组两条记录对应同一次操作，撤销后都须退出有效操作栈。 */
export function consumeScheduleEvent(db: SqlQuery, id: string, eventId: string, at: number): void {
  db.query(`UPDATE study_operations SET undone_at=? WHERE node_id=? AND undone_at IS NULL AND
    (event_id=? OR json_extract(after_state,'$.localGroup')=
       (SELECT json_extract(after_state,'$.localGroup') FROM study_operations WHERE event_id=?))`)
    .run(at, id, eventId, eventId);
}

/** 写入一条无快照的清除记录：只留卡片、时间与类型，不携带任何排程快照。 */
export function insertClearOperation(db: SqlQuery, eventId: string, nodeId: string, reviewedAt: number): boolean {
  return (
    Number(
      db
        .query(`INSERT OR IGNORE INTO study_operations
          (event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,'schedule',?,'{}',?)`)
        .run(
          eventId,
          studyClearSession,
          nodeId,
          reviewedAt,
          JSON.stringify({ details: { action: 'clear', category: 'clear', operation: 'clear-algorithm' } }),
        ).changes,
    ) > 0
  );
}

/** 只处理当前卡的待办附加状态。恢复时不接受快照指定的任意设置键。 */
export function removeTodoSetting(db: SqlQuery, id: string, field: 'todoOrigin'|'todoAdjustment'|'readingPendingGrade') {
  db.query('DELETE FROM settings WHERE key=?').run(field+':'+id);
}
