/** 学习域分析与统计存储：承接配额用量、FSRS 参数优化样本、统计汇总与历史图表 SQL。 */
import type { Repository } from '../../data/database';

type SqlRow = { [key: string]: unknown };

export interface QuotaUsageRow {
  folder_id: unknown;
  newCount: unknown;
  reviewCount: unknown;
  readingCount: unknown;
}

export function queryDailyQuotaUsage(repository: Repository, start: number): QuotaUsageRow[] {
  return repository
    .query(`SELECT r.review_deck_id AS folder_id,
    SUM(CASE WHEN l.before_stage=0 THEN 1 ELSE 0 END) AS newCount,
    SUM(CASE WHEN l.before_stage=2 OR
      (l.before_stage IN(1,3) AND json_extract(l.before_state,'$.dayLearning')=1)
      THEN 1 ELSE 0 END) AS reviewCount,
    0 AS readingCount
    FROM review_log l JOIN review_cards r ON r.node_id=l.node_id
    WHERE l.reviewed_at>=? AND l.undone_at IS NULL GROUP BY r.review_deck_id
    UNION ALL
    SELECT n.folder_id,0,0,COUNT(*)
    FROM reading_log l JOIN nodes n ON n.id=l.node_id
    WHERE l.reviewed_at>=? AND l.undone_at IS NULL GROUP BY n.folder_id`)
    .all(start, start) as unknown as QuotaUsageRow[];
}

export function queryOptimizationDecks(
  repository: Repository,
  reviewHistoryFrom: string,
  trainingHistory: string,
  minReviews: number,
): Array<{ folderId: string; title: string; count: number }> {
  return repository
    .query(`SELECT d.id AS folderId,d.title,count(*) AS count
    ${reviewHistoryFrom} WHERE ${trainingHistory}
    GROUP BY d.id HAVING count(*)>=? ORDER BY count DESC,d.id`)
    .all(minReviews) as Array<{ folderId: string; title: string; count: number }>;
}

export function queryOptimizationRows(
  repository: Repository,
  reviewHistoryFrom: string,
  conditions: string[],
  args: Array<string | number>,
  limit: number,
): SqlRow[] {
  return repository
    .query(`SELECT l.node_id,l.reviewed_at,l.rating,l.before_state,l.details
    ${reviewHistoryFrom} WHERE ${conditions.join(' AND ')}
    ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT ?`)
    .all(...args, limit) as SqlRow[];
}

export function queryRetentionReportRows(
  repository: Repository,
  reviewHistoryFrom: string,
  conditions: string[],
  args: Array<string | number>,
): SqlRow[] {
  return repository
    .query(`SELECT l.reviewed_at AS at,l.rating AS rating,
      json_extract(l.before_state,'$.lastReviewAt') AS lastReview,
      CAST(json_extract(l.details,'$.anki.lastIvl') AS REAL) AS ankiLastIvl,
      json_extract(l.details,'$.anki.type') AS ankiType,
      CAST(json_extract(l.after_state,'$.difficulty') AS REAL) AS difficulty
    ${reviewHistoryFrom}
    WHERE ${conditions.join(' AND ')}`)
    .all(...args) as SqlRow[];
}

/** 必须保持 .iterate() 流式游标与 SQL 侧 finalIntervalDays / stateDueAt 提取，避免大库全表加载 state JSON。 */
export function iterateClozeStatsRows(repository: Repository, scope: string, args: unknown[]): Iterable<SqlRow> {
  return repository
    .query(`SELECT n.id,n.created_at AS createdAt,n.study_ready AS studyReady,
      r.enabled,r.stage,r.due_at AS dueAt,r.buried_until AS buriedUntil,r.day_learning AS dayLearning,
      r.scheduled_days AS scheduledDays,r.stability,r.difficulty,r.last_review_at AS lastReviewAt,
      r.review_deck_id AS reviewDeckId,r.algorithm_version,
      CASE WHEN r.stage>0 AND r.scheduled_days=0 AND r.state LIKE '%finalIntervalDays%' THEN json_extract(r.state,'$.finalIntervalDays') END AS finalIntervalDays,
      CASE WHEN r.stage>0 AND r.due_at IS NULL AND r.state LIKE '%dueAt%' THEN json_extract(r.state,'$.dueAt') END AS stateDueAt
    FROM nodes n
    LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE ${scope} AND n.kind='cloze'`)
    .iterate(...(args as Array<string | number | null>)) as Iterable<SqlRow>;
}

export interface ReviewBucketRow {
  bucket: number;
  rating: number;
  stage: number;
  ivlBand: number;
  cnt: number;
  durMs: number;
}

export function queryGlobalReviewBuckets(repository: Repository): ReviewBucketRow[] {
  return repository
    .query(`SELECT
        g.bucket,g.rating,g.stage,g.ivl_band AS ivlBand,
        g.cnt-COALESCE(d.cnt,0) AS cnt,
        g.dur_ms-COALESCE(d.dur_ms,0) AS durMs
      FROM review_log_global_rollup g
      LEFT JOIN (
        SELECT r.bucket,r.rating,r.stage,r.ivl_band,SUM(r.cnt) AS cnt,SUM(r.dur_ms) AS dur_ms
        FROM nodes n JOIN review_log_node_rollup r ON r.node_id=n.id
        WHERE n.deleted_at IS NOT NULL OR n.kind='folder'
        GROUP BY r.bucket,r.rating,r.stage,r.ivl_band
      ) d ON d.bucket=g.bucket AND d.rating=g.rating AND d.stage=g.stage AND d.ivl_band=g.ivl_band
      WHERE g.cnt-COALESCE(d.cnt,0)>0`)
    .all() as unknown as ReviewBucketRow[];
}

export function queryScopedReviewBuckets(
  repository: Repository,
  revJoin: string,
  scope: string,
  args: unknown[],
): ReviewBucketRow[] {
  return repository
    .query(`SELECT
        l.bucket,l.rating,l.stage,l.ivl_band AS ivlBand,
        SUM(l.cnt) AS cnt,SUM(l.dur_ms) AS durMs
      ${revJoin}
      WHERE ${scope} AND l.cnt>0
      GROUP BY l.bucket,l.rating,l.stage,l.ivl_band`)
    .all(...(args as Array<string | number | null>)) as unknown as ReviewBucketRow[];
}

export function queryActiveFolderIds(repository: Repository): string[] {
  return (
    repository.query("SELECT id FROM nodes WHERE kind='folder' AND deleted_at IS NULL").all() as Array<{ id: unknown }>
  ).map(row => String(row.id));
}

export function queryReviewCountsByFolder(
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
  now: number,
  horizon: number,
): SqlRow[] {
  return repository
    .query(`${lock.cte}SELECT r.folder_id,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage IN(1,3) AND (CASE WHEN COALESCE(r.day_learning,0)=1 THEN r.due_at<=? ELSE r.due_at<=? END) THEN 1 ELSE 0 END) AS learning,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.due_at<=? THEN 1 ELSE 0 END) AS fsrsDue
    FROM review_cards r
    WHERE r.enabled=1 AND r.eligible=1 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause}
    GROUP BY r.folder_id`)
    .all(...(lock.args as Array<string | number | null>), now, now, horizon, now, now, horizon, now) as SqlRow[];
}

export function queryReadingCountsByFolder(repository: Repository, now: number): SqlRow[] {
  return repository
    .query(`SELECT s.folder_id,COUNT(*) AS readingDue
    FROM reading_state s
    WHERE s.enabled=1 AND s.eligible=1 AND s.due_at<=? AND COALESCE(s.buried_until,0)<=?
    GROUP BY s.folder_id`)
    .all(now, now) as SqlRow[];
}

export function queryReviewDeckTotals(repository: Repository): SqlRow[] {
  return repository
    .query('SELECT review_deck_id AS deckId,total FROM review_deck_totals WHERE total>0')
    .all() as SqlRow[];
}

export function queryReviewCountsByDeck(
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
  now: number,
  horizon: number,
): SqlRow[] {
  return repository
    .query(`${lock.cte}SELECT r.review_deck_id AS deckId,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning,
    SUM(CASE WHEN r.due_at<=? THEN 1 ELSE 0 END) AS due
    FROM review_cards r
    WHERE r.enabled=1 AND r.eligible=1 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause}
    GROUP BY r.review_deck_id`)
    .all(...(lock.args as Array<string | number | null>), now, now, horizon, now, now, horizon, now) as SqlRow[];
}

export function queryCardInfoRows(
  repository: Repository,
  nodeId: string,
  studyChangeSession: string,
  offset: number,
): {
  reviewRow: SqlRow | undefined;
  readingRow: SqlRow | undefined;
  total: number;
  everReviewed: boolean;
  historyRows: SqlRow[];
  aggregate: SqlRow;
  totalSeconds: number | null;
  tags: string[];
  timestamps: { createdAt: unknown; updatedAt: unknown };
} {
  const reviewRow = repository.query('SELECT * FROM review_cards WHERE node_id=?').get(nodeId) as SqlRow | undefined;
  const readingRow = repository.query('SELECT * FROM reading_state WHERE node_id=?').get(nodeId) as SqlRow | undefined;
  const eventFilter = `node_id=? AND session_id=? AND kind='schedule'
    AND json_extract(json_extract(after_state,'$.details'),'$.action') IN ('queue','tags')`;
  const total = Number(
    repository
      .query(`SELECT
    (SELECT count(*) FROM review_log WHERE node_id=?)+
    (SELECT count(*) FROM study_operations WHERE ${eventFilter}) AS n`)
      .get(nodeId, nodeId, studyChangeSession)!.n,
  );
  const everReviewed = Number(repository.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(nodeId)!.n) > 0;
  const historyRows = repository
    .query(`
    SELECT 'review' AS source,event_id AS id,reviewed_at AS at,rating,details,before_state,after_state,undone_at
      FROM review_log WHERE node_id=?
    UNION ALL
    SELECT 'event',event_id,reviewed_at,NULL,json_extract(after_state,'$.details'),
      before_state,json_extract(after_state,'$.schedule'),undone_at
      FROM study_operations WHERE ${eventFilter}
    ORDER BY at DESC,id DESC LIMIT 100 OFFSET ?`)
    .all(nodeId, nodeId, studyChangeSession, offset) as SqlRow[];
  const aggregate = repository
    .query(`SELECT MIN(CASE WHEN undone_at IS NULL THEN reviewed_at END) AS firstReview,
      MAX(CASE WHEN undone_at IS NULL THEN reviewed_at END) AS lastReview,
      SUM(CASE WHEN undone_at IS NULL THEN 1 ELSE 0 END) AS live
    FROM review_log WHERE node_id=?`)
    .get(nodeId) as SqlRow;
  let totalSeconds: number | null = null;
  try {
    const timeline = repository
      .query(`SELECT SUM(CAST(json_extract(details,'$.durationMs') AS REAL)) AS ms
      FROM review_log WHERE node_id=? AND undone_at IS NULL`)
      .get(nodeId);
    if (timeline?.ms !== null && timeline?.ms !== undefined) totalSeconds = Number(timeline.ms) / 1000;
  } catch {
    totalSeconds = null;
  }
  const tags = repository
    .query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag')
    .all(nodeId)
    .map(row => String(row.tag));
  const createdAt = repository.query('SELECT created_at FROM nodes WHERE id=?').get(nodeId)?.created_at;
  const updatedAt = repository.query('SELECT updated_at FROM nodes WHERE id=?').get(nodeId)?.updated_at;
  return {
    reviewRow,
    readingRow,
    total,
    everReviewed,
    historyRows,
    aggregate,
    totalSeconds,
    tags,
    timestamps: { createdAt, updatedAt },
  };
}

export function queryStatisticsSummaryAndForecast(
  repository: Repository,
  scope: string,
  args: unknown[],
  now: number,
  from: number,
): { summary: SqlRow; forecast: SqlRow[]; addedRows: Array<{ day: string; count: number }> } {
  const typedArgs = args as Array<string | number | null>;
  const summary = repository
    .query(`SELECT count(*) total,
    SUM(CASE WHEN n.kind='cloze' THEN 1 ELSE 0 END) tests,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=1 AND r.stage=0 AND n.study_ready=1 THEN 1 ELSE 0 END) newCards,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=1 AND r.stage>0 AND n.study_ready=1 THEN 1 ELSE 0 END) learned,
    SUM(CASE WHEN s.enabled=1 AND(n.kind!='cloze' OR r.enabled=0) THEN 1 ELSE 0 END) pushing,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=0 THEN 1 ELSE 0 END) suspended,
    SUM(CASE WHEN EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='leech') THEN 1 ELSE 0 END) leeches
    FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id WHERE ${scope}`)
    .get(...typedArgs) as SqlRow;
  const forecast = repository
    .query(`SELECT date(MAX(r.due_at,?)/1000,'unixepoch','localtime') day,count(*) count FROM review_cards r JOIN nodes n ON n.id=r.node_id LEFT JOIN reading_state s ON s.node_id=n.id
    WHERE ${scope} AND n.kind='cloze' AND n.study_ready=1 AND r.enabled=1 AND r.stage=2 AND r.due_at<=? GROUP BY day ORDER BY day`)
    .all(now, ...typedArgs, now + 3650 * 86400000) as SqlRow[];
  const addedRows = repository
    .query(`SELECT date(n.created_at,'localtime') day,count(*) count
    FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id WHERE ${scope} AND unixepoch(n.created_at)*1000>=? GROUP BY day ORDER BY day`)
    .all(...typedArgs, from) as Array<{ day: string; count: number }>;
  return { summary, forecast, addedRows };
}

export function queryReadingStatisticsData(
  repository: Repository,
  input: {
    scope: string;
    args: unknown[];
    now: number;
    from: number;
    readingEligible: string;
    readingDue: string;
    readingReleaseAt: string;
  },
): {
  summary: SqlRow;
  actions: Array<{ action: string; count: number }>;
  daily: Array<{ day: string; actions: number; reads: number; done: number }>;
  forecast: Array<{ day: string; count: number }>;
  allReadBuckets: Array<{ bucket: number; action: string; cnt: number }>;
} {
  const { scope, args, now, from, readingEligible, readingDue, readingReleaseAt } = input;
  const typedArgs = args as Array<string | number | null>;
  const readingHistory = `FROM reading_log l JOIN nodes n ON n.id=l.node_id LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id`;
  const summary = repository
    .query(`SELECT SUM(CASE WHEN n.kind!='cloze' THEN 1 ELSE 0 END) total,
    SUM(CASE WHEN n.kind='topic' THEN 1 ELSE 0 END) topics,
    SUM(CASE WHEN n.kind='material' THEN 1 ELSE 0 END) materials,
    SUM(CASE WHEN n.kind!='cloze' AND s.enabled=1 THEN 1 ELSE 0 END) pushing,
    SUM(CASE WHEN n.kind!='cloze' AND COALESCE(s.enabled,0)=0 THEN 1 ELSE 0 END) stopped,
    SUM(CASE WHEN n.kind!='cloze' AND COALESCE(s.enabled,0)=0 AND (
      SELECT l.action FROM reading_log l WHERE l.node_id=n.id AND l.undone_at IS NULL ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT 1)='dismiss' THEN 1 ELSE 0 END) completed,
    COUNT(CASE WHEN ${readingEligible} THEN 1 END) eligible,
    COUNT(CASE WHEN ${readingDue} THEN 1 END) dueToday
    FROM nodes n LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE ${scope}`)
    .get(now, now, ...typedArgs) as SqlRow;
  const actions = repository
    .query(`SELECT l.action,count(*) count ${readingHistory}
    WHERE ${scope} AND l.undone_at IS NULL AND l.reviewed_at>=? GROUP BY l.action`)
    .all(...typedArgs, from) as Array<{ action: string; count: number }>;
  const daily = repository
    .query(`SELECT date(l.reviewed_at/1000,'unixepoch','localtime') day,count(*) actions,
    SUM(CASE WHEN l.action='read' THEN 1 ELSE 0 END) reads,SUM(CASE WHEN l.action='dismiss' THEN 1 ELSE 0 END) done
    ${readingHistory} WHERE ${scope} AND l.undone_at IS NULL AND l.reviewed_at>=?
    GROUP BY day ORDER BY day`)
    .all(...typedArgs, from) as Array<{ day: string; actions: number; reads: number; done: number }>;
  const forecast = repository
    .query(`SELECT date(MAX(${readingReleaseAt},?)/1000,'unixepoch','localtime') day,count(*) count
    FROM reading_state s JOIN nodes n ON n.id=s.node_id LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE ${scope} AND ${readingEligible} AND ${readingReleaseAt}<=?
    GROUP BY day ORDER BY day`)
    .all(now, ...typedArgs, now + 3650 * 86400000) as Array<{ day: string; count: number }>;
  const allReadBuckets = repository
    .query(`SELECT CAST(l.reviewed_at/900000 AS INTEGER) AS bucket,l.action,COUNT(*) AS cnt ${readingHistory}
    WHERE ${scope} AND l.undone_at IS NULL GROUP BY bucket,l.action`)
    .all(...typedArgs) as Array<{ bucket: number; action: string; cnt: number }>;
  return { summary, actions, daily, forecast, allReadBuckets };
}

export function querySimulationData(
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
  scope: { filter: string; args: unknown[] },
  validRecall: string,
): { rows: SqlRow[]; history: SqlRow[] } {
  const rows = repository
    .query(`${lock.cte}SELECT n.id,r.state,r.due_at,r.stage,r.algorithm_version,r.review_deck_id FROM review_cards r JOIN nodes n ON n.id=r.node_id
    WHERE r.enabled=1 AND n.kind='cloze' AND n.study_ready=1 AND n.deleted_at IS NULL AND ${lock.clause} ${scope.filter}`)
    .all(...(lock.args as Array<string | number | null>), ...(scope.args as Array<string | number | null>)) as SqlRow[];
  const history = repository
    .query(`SELECT r.review_deck_id,l.rating,COUNT(*) AS count
    FROM review_log l JOIN nodes n ON n.id=l.node_id JOIN review_cards r ON r.node_id=n.id
    WHERE n.kind='cloze' AND n.deleted_at IS NULL AND l.undone_at IS NULL AND ${validRecall} ${scope.filter}
    GROUP BY r.review_deck_id,l.rating`)
    .all(...(scope.args as Array<string | number | null>)) as SqlRow[];
  return { rows, history };
}
