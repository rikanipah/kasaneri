/** 离线复习裁决的原始证据、当前状态检查和防重放收据。 */
import type { SqlQuery } from './ops-sql';
import { studyClearSession } from './study-clear-sql';

export function pendingClearRows(db: SqlQuery) {
  return db.query("SELECT key,value FROM settings WHERE key GLOB 'clearRatingPending:*' ORDER BY key").all() as Array<{
    key: string;
    value: string;
  }>;
}

/** 只允许从仍为清除时初始状态的检测卡重算，不能覆盖用户的新排程。 */
export function clearReviewBase(db: SqlQuery, cardId: string, clearId: string) {
  return db
    .query(`SELECT r.revision,r.state,r.review_deck_id,r.algorithm_version,r.due_at
    FROM review_cards r JOIN nodes n ON n.id=r.node_id JOIN reading_state s ON s.node_id=n.id
    JOIN study_operations c ON c.node_id=n.id AND c.session_id=? AND c.event_id=?
    WHERE n.id=? AND n.kind='cloze' AND n.deleted_at IS NULL AND c.undone_at IS NULL
      AND r.enabled=1 AND r.stage=0 AND r.reps=0 AND r.last_review_at IS NULL AND r.buried_until=0
      AND s.enabled=0 AND s.last_read_at IS NULL AND s.reps=0 AND r.due_at=c.reviewed_at
      AND NOT EXISTS (SELECT 1 FROM node_tags WHERE node_id=n.id AND tag IN ('hold','buried','leech'))
      AND NOT EXISTS (SELECT 1 FROM review_log WHERE node_id=n.id)
      AND NOT EXISTS (SELECT 1 FROM reading_log WHERE node_id=n.id)
      AND NOT EXISTS (SELECT 1 FROM study_operations WHERE node_id=n.id AND event_id<>c.event_id)`)
    .get(studyClearSession, clearId, cardId);
}

export function clearEventFree(db: SqlQuery, eventId: string) {
  return !db
    .query(`SELECT 1 FROM sync_op_stream WHERE event_id=?
    UNION ALL SELECT 1 FROM review_log WHERE event_id=?
    UNION ALL SELECT 1 FROM reading_log WHERE event_id=?
    UNION ALL SELECT 1 FROM study_operations WHERE event_id=?
    UNION ALL SELECT 1 FROM settings WHERE key IN ('clearRatingResolved:'||?,'clearedReviewOwner:'||?) LIMIT 1`)
    .get(eventId, eventId, eventId, eventId, eventId, eventId);
}

export function knownClearedReview(db: SqlQuery, cardId: string, eventId: string) {
  return !!db
    .query(`SELECT 1 FROM sync_op_stream WHERE event_id=? AND kind='review'
    AND EXISTS (SELECT 1 FROM settings WHERE key='clearedReviewOwner:'||? AND value=json_quote(?))
    AND NOT EXISTS (SELECT 1 FROM review_log WHERE event_id=?)`)
    .get(eventId, eventId, cardId, eventId);
}

export function replayedRatings(db: SqlQuery, cardId: string) {
  return db
    .query(`SELECT event_id AS eventId, reviewed_at AS at, rating, undone_at AS undone
    FROM review_log WHERE node_id=? ORDER BY rowid`)
    .all(cardId);
}

export function retireDiscardedRating(db: SqlQuery, eventId: string) {
  return db.query("INSERT INTO sync_op_stream(kind,event_id) VALUES('review',?)").run(eventId).changes === 1;
}

export function erasePendingRating(db: SqlQuery, key: string, value: string) {
  return db.query('DELETE FROM settings WHERE key=? AND value=?').run(key, value).changes === 1;
}

export function insertClearDecision(db: SqlQuery, key: string, receipt: unknown) {
  return db.query('INSERT INTO settings(key,value) VALUES(?,?)').run(key, JSON.stringify(receipt)).changes === 1;
}
