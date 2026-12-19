/** 清除凭据只取单卡历史，次序与同步到达顺序分离。 */
import type { StatementSync } from 'node:sqlite';
import { studyClearSession } from '../../sync/store';

type MarkerReader<Sql extends string> = {
  readonly query: (sql: Sql) => Pick<StatementSync, 'all'>;
};

const activeMarkersSql = `SELECT c.node_id AS id,c.event_id AS event,c.reviewed_at AS at,s.value AS marker
    FROM study_operations c JOIN settings s ON s.key='clearMarker:'||c.event_id
    JOIN nodes n ON n.id=c.node_id WHERE c.session_id=? AND c.undone_at IS NULL AND n.deleted_at IS NULL
    ORDER BY c.node_id`;
export function activeClearMarkers(db: MarkerReader<typeof activeMarkersSql>) {
  return db.query(activeMarkersSql).all(studyClearSession);
}

const competingMarkersSql = `SELECT key,value FROM settings WHERE key GLOB 'clearMarkerPending:*' AND key<>?
    AND json_extract(value,'$.marker.cardId')=? AND json_extract(value,'$.marker.previous') IS ?`;
export function competingClearMarkers(
  db: MarkerReader<typeof competingMarkersSql>,
  id: string,
  previous: string | null,
  clearId: string,
) {
  return db.query(competingMarkersSql).all('clearMarkerPending:' + clearId, id, previous) as Array<{
    key: string;
    value: string;
  }>;
}

const identitySql = `SELECT n.kind,n.priority,r.enabled AS review,s.enabled AS push,r.review_deck_id AS deck,
      EXISTS(SELECT 1 FROM node_tags WHERE node_id=n.id AND tag='hold') AS held
    FROM nodes n JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE n.id=? AND n.deleted_at IS NULL AND n.kind<>'folder'`;
const reviewsSql = `SELECT event_id AS event,reviewed_at AS at,rating,undone_at AS undone,
    CASE WHEN json_valid(details) THEN json_extract(details,'$.clearObservation') END AS observed
    FROM review_log WHERE node_id=? ORDER BY rowid`;
// 仅为本地摘要读取附加历史。无此类记录时，旧版本的列、内容和排序不变。
const localHistory = `session_id='card-history-v1' AND kind='schedule' AND
    CASE WHEN json_valid(after_state) THEN json_extract(after_state,'$.operation') END IN ('priority','excerpt')`;
const ledgerSql = `SELECT 'reading' AS kind,event_id,reviewed_at,action,undone_at FROM reading_log WHERE node_id=?
    UNION ALL SELECT 'schedule',event_id,reviewed_at,NULL,undone_at FROM study_operations
    WHERE node_id=? AND session_id IN ('sync-schedule-v1','sync-priority-v1')
    UNION ALL SELECT 'local',event_id,reviewed_at,after_state,undone_at FROM study_operations private
    WHERE node_id=? AND ${localHistory}
    AND event_id NOT IN (SELECT json_extract(after_state,'$.priorityOrigin') FROM study_operations
      WHERE node_id=? AND session_id='sync-priority-v1' AND json_type(after_state,'$.priorityOrigin')='text')
    AND NOT EXISTS (SELECT 1 FROM study_operations proof
      WHERE proof.event_id='schedule:'||private.event_id AND proof.node_id=private.node_id
      AND proof.session_id='sync-schedule-v1' AND proof.reviewed_at=private.reviewed_at
      AND proof.undone_at IS private.undone_at AND json_extract(private.after_state,'$.operation')='excerpt'
      AND json_extract(proof.after_state,'$.compensation')=1
      AND json_extract(json_extract(proof.after_state,'$.details'),'$.excerptEvent')=private.event_id)
    UNION ALL SELECT 'anki',json_array(source_key,review_id,card_id),reviewed_at,raw,NULL FROM anki_review_log
    WHERE node_id=? ORDER BY kind,event_id` as const;
// 本机评价操作与对应日志同编号。孤立操作、未决事件和冲突一律不随远端标记静默丢弃。
const unresolvedSql =
  `SELECT 1 FROM study_operations o WHERE node_id=? AND session_id NOT IN (?, 'sync-schedule-v1','sync-priority-v1')
    AND NOT COALESCE((${localHistory}),0)
    AND NOT EXISTS(SELECT 1 FROM review_log WHERE node_id=o.node_id AND event_id=o.event_id AND o.kind='fsrs')
    AND NOT EXISTS(SELECT 1 FROM reading_log WHERE node_id=o.node_id AND event_id=o.event_id AND o.kind='reading')
    UNION ALL SELECT 1 FROM settings WHERE
    (key GLOB 'syncPendingOp:*' OR key GLOB 'syncConflictRecord:*' OR key GLOB 'clearRatingPending:*')
    AND CASE WHEN NOT json_valid(value) THEN 1
      WHEN key GLOB 'syncConflictRecord:*' AND json_extract(value,'$.archived')=1
        AND json_extract(value,'$.reason')='replayed-rejoin'
        AND EXISTS (SELECT 1 FROM study_operations proof
          WHERE proof.event_id=json_extract(settings.value,'$.detail.local.id')
          AND proof.node_id=json_extract(settings.value,'$.detail.nodeId')
          AND proof.session_id='sync-schedule-v1' AND proof.undone_at IS NULL
          AND json_extract(proof.after_state,'$.replayedRejoin')=json_extract(settings.value,'$.detail.incoming.id'))
      THEN 0 ELSE
      (json_extract(value,'$.nodeId')=? OR json_extract(value,'$.detail.nodeId')=? OR json_extract(value,'$.fact.cardId')=?)
      END LIMIT 1` as const;

type BaselineReader = {
  query(sql: typeof identitySql | typeof unresolvedSql): Pick<StatementSync, 'get'>;
  query(sql: typeof reviewsSql | typeof ledgerSql): Pick<StatementSync, 'all'>;
};
export function exchangeBaseline(db: BaselineReader, id: string) {
  const identity = db.query(identitySql).get(id);
  const reviews = db.query(reviewsSql).all(id) as Array<{
    event: string;
    at: number;
    rating: number;
    undone: number | null;
    observed: string | null;
  }>;
  const ledger = db.query(ledgerSql).all(id, id, id, id, id);
  const unresolved = db.query(unresolvedSql).get(id, studyClearSession, id, id, id);
  return { identity, reviews, ledger, unresolved };
}

const releaseAfterClearSql = `UPDATE settings SET key='syncPendingOp:'||json_extract(value,'$.id')
    WHERE key GLOB ? AND key=?||json_extract(value,'$.id') AND json_extract(value,'$.nodeId')=?`;
/** 仅在对应清除成功后，才将随后产生的评价交还给常规同步队列。 */
export function releaseAfterClear(
  db: { query(sql: typeof releaseAfterClearSql): Pick<StatementSync, 'run'> },
  id: string,
  clearId: string,
) {
  const prefix = 'clearAfter:' + clearId + ':';
  db.query(releaseAfterClearSql).run(prefix + '*', prefix, id);
}
