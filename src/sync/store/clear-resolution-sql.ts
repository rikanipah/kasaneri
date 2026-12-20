/** 离线复习裁决的原始证据、当前状态检查和防重放收据。 */
import type { SelectReader, WriteStatement } from './ops-sql';
import { studyClearSession } from './study-clear-sql';

const pendingClearRowsSql = "SELECT key,value FROM settings WHERE key GLOB 'clearRatingPending:*' ORDER BY key";
export function pendingClearRows(db: SelectReader<typeof pendingClearRowsSql, 'all'>) {
  return db.query(pendingClearRowsSql).all() as Array<{
    key: string;
    value: string;
  }>;
}

const clearReviewBaseSql = `SELECT r.revision,r.state,r.review_deck_id,r.algorithm_version,r.due_at
    FROM review_cards r JOIN nodes n ON n.id=r.node_id JOIN reading_state s ON s.node_id=n.id
    JOIN study_operations c ON c.node_id=n.id AND c.session_id=? AND c.event_id=?
    WHERE n.id=? AND n.kind='cloze' AND n.deleted_at IS NULL AND c.undone_at IS NULL
      AND r.enabled=1 AND r.stage=0 AND r.reps=0 AND r.last_review_at IS NULL AND r.buried_until=0
      AND s.enabled=0 AND s.last_read_at IS NULL AND s.reps=0 AND r.due_at=c.reviewed_at
      AND NOT EXISTS (SELECT 1 FROM node_tags WHERE node_id=n.id AND tag IN ('hold','buried','leech','later'))
      AND NOT EXISTS (SELECT 1 FROM review_log WHERE node_id=n.id)
      AND NOT EXISTS (SELECT 1 FROM reading_log WHERE node_id=n.id)
      AND NOT EXISTS (SELECT 1 FROM study_operations WHERE node_id=n.id AND event_id<>c.event_id)`;
/** 只允许从仍为清除时初始状态的检测卡重算，不能覆盖用户的新排程。 */
export function clearReviewBase(db: SelectReader<typeof clearReviewBaseSql, 'get'>, cardId: string, clearId: string) {
  return db.query(clearReviewBaseSql).get(studyClearSession, clearId, cardId);
}

const clearEventFreeSql = `SELECT 1 FROM sync_op_stream WHERE event_id=?
    UNION ALL SELECT 1 FROM review_log WHERE event_id=?
    UNION ALL SELECT 1 FROM reading_log WHERE event_id=?
    UNION ALL SELECT 1 FROM study_operations WHERE event_id=?
    UNION ALL SELECT 1 FROM settings WHERE key IN ('clearRatingResolved:'||?,'clearedReviewOwner:'||?) LIMIT 1`;
export function clearEventFree(db: SelectReader<typeof clearEventFreeSql, 'get'>, eventId: string) {
  return !db.query(clearEventFreeSql).get(eventId, eventId, eventId, eventId, eventId, eventId);
}

const knownClearedReviewSql = `SELECT 1 FROM sync_op_stream WHERE event_id=? AND kind='review'
    AND EXISTS (SELECT 1 FROM settings WHERE key='clearedReviewOwner:'||? AND value=json_quote(?))
    AND NOT EXISTS (SELECT 1 FROM review_log WHERE event_id=?)`;
export function knownClearedReview(
  db: SelectReader<typeof knownClearedReviewSql, 'get'>,
  cardId: string,
  eventId: string,
) {
  return !!db.query(knownClearedReviewSql).get(eventId, eventId, cardId, eventId);
}

const replayedRatingsSql = `SELECT event_id AS eventId, reviewed_at AS at, rating, undone_at AS undone
    FROM review_log WHERE node_id=? ORDER BY rowid`;
export function replayedRatings(db: SelectReader<typeof replayedRatingsSql, 'all'>, cardId: string) {
  return db.query(replayedRatingsSql).all(cardId);
}

const retireDiscardedRatingSql = "INSERT INTO sync_op_stream(kind,event_id) VALUES('review',?)";
export function retireDiscardedRating(db: WriteStatement<typeof retireDiscardedRatingSql>, eventId: string) {
  return db.query(retireDiscardedRatingSql).run(eventId).changes === 1;
}

type DecisionKey = `clearRating${'Decision' | 'Exchange' | 'Resolved' | 'Dispute' | 'Waiting'}:${string}`;
type PendingKey = `clearRatingPending:${string}`;
type KeyedWrite<Sql extends string, Key extends string> = {
  query(sql: Sql): { run(key: Key, value: string): { changes: number | bigint } };
};

export function erasePendingRating(
  db: KeyedWrite<'DELETE FROM settings WHERE key=? AND value=?', PendingKey>,
  key: PendingKey,
  value: string,
) {
  return db.query('DELETE FROM settings WHERE key=? AND value=?').run(key, value).changes === 1;
}

export function insertClearDecision(
  db: KeyedWrite<'INSERT INTO settings(key,value) VALUES(?,?)', DecisionKey>,
  key: DecisionKey,
  receipt: unknown,
) {
  return db.query('INSERT INTO settings(key,value) VALUES(?,?)').run(key, JSON.stringify(receipt)).changes === 1;
}
