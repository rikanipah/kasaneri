/** 统计单个学习日的复习额度和去重待办推送用量。 */
import type { Repository } from '../../core/model';
import type { StudyLock } from './deck-scope';

type QuotaQuery =
  | `SELECT r.review_deck_id AS folder_id,${string}`
  | `SELECT DISTINCT l.node_id AS node_id, n.folder_id AS folder_id${string}`
  | `SELECT t.review_deck_id AS id,${string}`
  | `${StudyLock['cte']}SELECT r.review_deck_id AS id,${string}`;

export type QuotaReader = {
  readonly query: ((sql: QuotaQuery) => Pick<ReturnType<Repository['query']>, 'all'>) &
    ((sql: `SELECT total FROM review_due_day_totals WHERE ${string}`) => Pick<ReturnType<Repository['query']>, 'get'>);
};

export type QuotaUsageRow = {
  folder_id: unknown;
  newCount: unknown;
  reviewCount: unknown;
  readingCount: unknown;
};

export type DailyReadingPushRow = {
  node_id: unknown;
  folder_id: unknown;
};

export function queryDailyQuotaUsage(repository: QuotaReader, start: number): QuotaUsageRow[] {
  return repository
    .query(`SELECT r.review_deck_id AS folder_id,
    SUM(CASE WHEN l.before_stage=0 THEN 1 ELSE 0 END) AS newCount,
    SUM(CASE WHEN l.before_stage=2 OR
      (l.before_stage IN(1,3) AND json_extract(l.before_state,'$.dayLearning')=1)
      THEN 1 ELSE 0 END) AS reviewCount,
    0 AS readingCount
    FROM review_log l JOIN review_cards r ON r.node_id=l.node_id
    WHERE l.reviewed_at>=? AND l.undone_at IS NULL
      AND CASE WHEN json_valid(l.details) THEN COALESCE(json_extract(l.details,'$.shortTermRepeat'),0)=0 ELSE 1 END
    GROUP BY r.review_deck_id`)
    .all(start) as QuotaUsageRow[];
}

export function queryDailyReadingPushNodes(repository: QuotaReader, start: number, end: number): DailyReadingPushRow[] {
  return repository
    .query(`SELECT DISTINCT l.node_id AS node_id, n.folder_id AS folder_id
    FROM reading_log l LEFT JOIN nodes n ON n.id=l.node_id
    WHERE l.reviewed_at>=? AND l.reviewed_at<? AND l.undone_at IS NULL AND l.action!='soon'
      AND COALESCE(json_extract(l.after_state,'$.source'),'push')!='tree'`)
    .all(start, end) as DailyReadingPushRow[];
}
