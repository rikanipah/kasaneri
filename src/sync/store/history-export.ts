/** 裁决重算只进本机统计。按本机收据过滤全量索引、旧游标补发及增量摘要。 */
import type { StatementSync } from 'node:sqlite';
import type { EventRowsReader, SelectReader, ReviewLogRow, ReadingLogRow } from './ops-sql';

const sharedReviewFilter =
  `event_id NOT IN (SELECT substr(key,length('clearRatingResolved:')+1) FROM settings WHERE key GLOB 'clearRatingResolved:*')`;
export const shareReview = (prefix = '') =>
  prefix
    ? `NOT EXISTS (SELECT 1 FROM settings WHERE key='clearRatingResolved:'||${prefix}event_id)`
    : sharedReviewFilter;

export function readReviewLogRows(db: EventRowsReader, payload: string): ReviewLogRow[] {
  return db
    .query(`SELECT * FROM review_log WHERE event_id IN(SELECT value FROM json_each(?)) AND ${shareReview()}`)
    .all(payload) as ReviewLogRow[];
}

export function readReadingLogRows(db: EventRowsReader, payload: string): ReadingLogRow[] {
  return db
    .query('SELECT * FROM reading_log WHERE event_id IN(SELECT value FROM json_each(?))')
    .all(payload) as ReadingLogRow[];
}

const withStudyChanges = `WITH events AS (
        SELECT event_id,reviewed_at FROM review_log WHERE ${sharedReviewFilter} UNION ALL
        SELECT event_id,reviewed_at FROM reading_log
      )
      SELECT event_id FROM (
        SELECT e.event_id,e.reviewed_at,COALESCE(s.rowid,0) AS sequence
          FROM events e LEFT JOIN study_operations s ON s.event_id=e.event_id
        UNION ALL
        SELECT event_id,reviewed_at,rowid FROM study_operations WHERE session_id IN (?,'sync-priority-v1')
      ) ORDER BY reviewed_at,sequence,event_id` as const;
const reviewIds = `SELECT event_id FROM review_log WHERE ${sharedReviewFilter}` as const;
const readingIds = 'SELECT event_id FROM reading_log';
const discardedIds = 'SELECT event_id FROM sync_discarded_events';

export function readHistoryEventIds(
  db: {
    readonly query: (sql: typeof withStudyChanges | typeof reviewIds | typeof readingIds) => Pick<StatementSync, 'all'>;
  },
  includeStudyChanges: boolean,
  session: string,
): string[] {
  if (includeStudyChanges) {
    return db
      .query(withStudyChanges)
      .all(session)
      .map(row => String((row as { event_id: unknown }).event_id));
  }
  const review = db
    .query(reviewIds)
    .all()
    .map(row => String((row as { event_id: unknown }).event_id));
  const reading = db
    .query(readingIds)
    .all()
    .map(row => String((row as { event_id: unknown }).event_id));
  return review.concat(reading);
}

export function readDiscardedEventIds(db: SelectReader<typeof discardedIds, 'all'>): string[] {
  return db
    .query(discardedIds)
    .all()
    .map(row => String((row as { event_id: unknown }).event_id));
}
