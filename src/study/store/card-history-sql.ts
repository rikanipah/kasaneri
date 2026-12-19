/** 合并三类卡片历史，先按类别、时间和稳定次序分页，再读取本页快照。 */
import type { StatisticsReader } from './analytics-sql';
import { t } from '../../core/i18n';
import { studyClearSession } from '../../sync/store';
import type { CardInfoHistoryRow } from './sql-rows';

export function queryHistoryPage(db: StatisticsReader, id: string, session: string, offset: number, category = 'all') {
  if (!['all', 'review', 'operation', 'todo'].includes(category)) throw Error(t('筛选条件无效。'));
  const args = [id, session, studyClearSession, id, id, id, category, category];
  const history = `WITH ops AS (
    SELECT rowid AS seq,
      COALESCE(CASE WHEN json_valid(after_state) THEN json_extract(after_state,'$.historyId') END,event_id) AS event_id,
      reviewed_at, session_id,
      CASE WHEN json_valid(after_state) THEN json_extract(after_state,'$.details') END AS payload,
      CASE WHEN json_valid(after_state) THEN json_extract(after_state,'$.operation') END AS localOp
    FROM study_operations WHERE node_id=? AND kind='schedule'
      AND session_id IN (?,?,'card-history-v1','sync-priority-v1')
      AND CASE WHEN json_valid(after_state) THEN COALESCE(json_extract(after_state,'$.compensation'),0)=0 ELSE 0 END
  ), classified AS (
    SELECT seq,event_id,reviewed_at,session_id,localOp,
      CASE WHEN json_valid(payload) THEN json_extract(payload,'$.action') END AS action,
      CASE WHEN json_valid(payload) THEN json_extract(payload,'$.category') END AS category,
      CASE WHEN json_valid(payload) THEN json_extract(payload,'$.groupId') END AS batch
    FROM ops
  ), entries(source,category,id,at,seq,groupId) AS (
    SELECT CASE WHEN session_id='card-history-v1' OR localOp IN ('priority','excerpt') THEN 'local'
      WHEN action='clear' THEN 'clear' ELSE 'event' END,
      CASE WHEN localOp='excerpt' THEN 'todo' WHEN category IN ('review','todo') THEN category ELSE 'operation' END,
      event_id, reviewed_at, seq, batch FROM classified
      WHERE action IN ('queue','tags','clear') OR localOp IN ('priority','excerpt')
    UNION ALL
    SELECT 'review','review',event_id,reviewed_at,rowid,
      CASE WHEN json_valid(details) THEN COALESCE(json_extract(details,'$.parentEventId'),event_id) ELSE event_id END
      FROM review_log WHERE node_id=?
    UNION ALL
    SELECT 'todo','todo',event_id,reviewed_at,rowid,NULL FROM reading_log WHERE node_id=?
    UNION ALL
    SELECT 'leech','review','leech:'||event_id,reviewed_at,rowid,
      COALESCE(json_extract(details,'$.parentEventId'),event_id)
      FROM review_log WHERE node_id=? AND CASE WHEN json_valid(details) THEN
        json_extract(details,'$.leechEffect.previous.reviewEnabled')=1 AND
        json_extract(details,'$.leechEffect.after.reviewEnabled')=0 ELSE 0 END
  ), filtered AS (SELECT * FROM entries WHERE ?='all' OR category=?)` as const;
  const total = Number(db.query(`${history} SELECT COUNT(*) AS n FROM filtered`).get(...args)!.n);
  const historyRows = db
    .query(
      `${history}, page AS (
    SELECT * FROM filtered ORDER BY at DESC, seq DESC, id DESC, source DESC LIMIT 100 OFFSET ?
  ) SELECT p.*,r.rating,
    CASE p.source WHEN 'review' THEN r.details WHEN 'todo' THEN d.action
      WHEN 'local' THEN json_extract(o.after_state,'$.operation')
      WHEN 'event' THEN json_extract(o.after_state,'$.details') END AS details,
    COALESCE(r.before_state,d.before_state,o.before_state) AS before_state,
    CASE WHEN p.source='event' THEN json_extract(o.after_state,'$.schedule')
      ELSE COALESCE(r.after_state,d.after_state,o.after_state) END AS after_state,
    COALESCE(r.undone_at,d.undone_at,o.undone_at) AS undone_at
    FROM page p LEFT JOIN review_log r ON p.source IN ('review','leech') AND r.rowid=p.seq
    LEFT JOIN reading_log d ON p.source='todo' AND d.rowid=p.seq
    LEFT JOIN study_operations o ON p.source IN ('event','local','clear') AND o.rowid=p.seq
    ORDER BY p.at DESC,p.seq DESC,p.id DESC,p.source DESC`,
    )
    .all(...args, offset) as CardInfoHistoryRow[];
  return { total, historyRows };
}
