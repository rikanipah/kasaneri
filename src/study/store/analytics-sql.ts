/** 学习域分析与统计存储：承接FSRS 参数优化样本、统计汇总与历史图表 SQL。 */
import type { StudyLock } from './deck-scope';
import type { Repository } from '../../core/model';
import { queryHistoryPage } from './card-history-sql';

import {
  queryMaterializedReadingByFolder,
  queryMaterializedReviewByDeck,
  queryMaterializedReviewByFolder,
} from './due-totals-sql';
import type {
  CardInfoAggregateRow,
  CardInfoHistoryRow,
  CardReadingRow,
  CardReviewRow,
  ClozeStatsRow,
  DeckReviewCountRow,
  FolderReadingCountRow,
  FolderReviewCountRow,
  OptimizationRow,
  ReadingStatisticsSummaryRow,
  RetentionReportRow,
  ReviewDeckTotalRow,
  SimulationCardRow,
  SimulationHistoryRow,
  StatisticsSummaryRow,
} from './sql-rows';

export type {
  CardInfoAggregateRow,
  CardInfoHistoryRow,
  CardReadingRow,
  CardReviewRow,
  ClozeStatsRow,
  DeckReviewCountRow,
  FolderReadingCountRow,
  FolderReviewCountRow,
  OptimizationRow,
  ReadingStatisticsSummaryRow,
  RetentionReportRow,
  ReviewDeckTotalRow,
  SimulationCardRow,
  SimulationHistoryRow,
  StatisticsSummaryRow,
};

export const validRecall = `COALESCE(json_extract(l.details,'$.shortTermRepeat'),0)=0 AND l.rating IN (1,2,3,4) AND
  COALESCE(json_extract(l.details,'$.anki.type'),-1) NOT IN (4,5) AND NOT (
    COALESCE(json_extract(l.details,'$.anki.type'),-1)=3 AND
    COALESCE(json_extract(l.details,'$.anki.factor'),-1)=0
  )`;

export const reviewHistoryFrom = `FROM review_log l JOIN nodes n ON n.id=l.node_id
  JOIN review_cards r ON r.node_id=n.id JOIN review_decks d ON d.id=r.review_deck_id`;
export const activeReviewHistory = "n.kind='cloze' AND n.deleted_at IS NULL AND d.deleted_at IS NULL";

// 资格枚举、断点指纹和训练读取共用过滤条件。CASE 保证坏 JSON 不会触发提取异常。
export const trainingHistory = `l.undone_at IS NULL AND ${activeReviewHistory}
  AND n.id<>'' AND l.event_id<>'' AND typeof(l.reviewed_at)='integer'
  AND l.reviewed_at BETWEEN 1 AND 253402207200000
  AND CASE WHEN json_valid(l.details) AND json_valid(l.before_state) THEN
    (${validRecall})
    AND json_type(l.details)='object' AND json_type(l.before_state) IN ('object','null')
    AND COALESCE(json_extract(l.details,'$.anki.type'),-1) NOT IN ('4','5')
    AND NOT (COALESCE(json_extract(l.details,'$.anki.type'),-1) IN (3,'3')
      AND COALESCE(json_extract(l.details,'$.anki.factor'),-1) IN (0,'0'))
    AND (json_type(l.before_state,'$.state') IS NULL
      OR json_extract(l.before_state,'$.state') IN (0,1,2,3,'New','Learning','Review','Relearning'))
    ELSE 0 END`;

// 只授予当前统计所需的查询形状与读取方式，训练样本仅允许流式读取。
type ReportReader<Sql extends string, Method extends 'all' | 'get' | 'iterate' = 'all'> = {
  readonly query: (sql: Sql) => Pick<ReturnType<Repository['query']>, Method>;
};

export type OptimizationDeckReader = ReportReader<
  | 'PRAGMA table_info(review_decks)'
  | `SELECT d.id AS folderId,d.title,count(*) AS count${string}ORDER BY count DESC,d.id`
  | `WITH RECURSIVE
    subtree(ancestor_id,deck_id) AS (${string}SELECT d.id AS folderId,d.title,counts.count${string}ORDER BY tree.path`
>;
export type OptimizationCountReader = ReportReader<`SELECT count(*) AS count ${string}`>;
export type TrainingReader = ReportReader<
  `SELECT l.node_id,l.reviewed_at,l.rating,l.before_state,l.details${string}ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT ?`,
  'iterate'
>;
export type RetentionReader = ReportReader<`SELECT l.reviewed_at AS at,l.rating AS rating,${string}`>;

export function queryOptimizationDecks(
  repository: OptimizationDeckReader,
  reviewHistoryFrom: string,
  trainingHistory: string,
  minReviews: number,
  cutoffs: Array<readonly [string, number]> = [],
): Array<{ folderId: string; title: string; count: number }> {
  // 极简测试库只登记 id/title/deleted_at 时退回直属计数；真实库按继承树递归汇总。
  const columns = repository.query('PRAGMA table_info(review_decks)').all() as Array<{ name: string }>;
  if (!columns.some(column => column.name === 'parent_id')) {
    return repository
      .query(`SELECT d.id AS folderId,d.title,count(*) AS count
      ${reviewHistoryFrom} WHERE ${trainingHistory}
      GROUP BY d.id HAVING count(*)>=? ORDER BY count DESC,d.id`)
      .all(minReviews) as Array<{ folderId: string; title: string; count: number }>;
  }
  // 每级汇总本级与全部存活子孙的有效历史；结果按根到叶的深度优先顺序输出。
  return repository
    .query(`WITH RECURSIVE
    subtree(ancestor_id,deck_id) AS (
      SELECT id,id FROM review_decks WHERE deleted_at IS NULL
      UNION ALL
      SELECT subtree.ancestor_id,child.id FROM review_decks child
      JOIN subtree ON child.parent_id=subtree.deck_id WHERE child.deleted_at IS NULL
    ),
    tree(id,path) AS (
      SELECT id,printf('%020d',COALESCE(position,0))||'|'||id FROM review_decks
      WHERE deleted_at IS NULL AND parent_id IS NULL
      UNION ALL
      SELECT child.id,tree.path||'/'||printf('%020d',COALESCE(child.position,0))||'|'||child.id
      FROM tree JOIN review_decks child ON child.parent_id=tree.id WHERE child.deleted_at IS NULL
    ),
    ${cutoffs.length ? "cutoffs(id,ms) AS MATERIALIZED (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))," : ''}
    counts AS (
      SELECT subtree.ancestor_id AS folderId,count(*) AS count
      ${reviewHistoryFrom}
      JOIN subtree ON subtree.deck_id=r.review_deck_id
      ${cutoffs.length ? 'LEFT JOIN cutoffs ON cutoffs.id=subtree.ancestor_id' : ''}
      WHERE ${trainingHistory} ${cutoffs.length ? 'AND l.reviewed_at>=COALESCE(cutoffs.ms,0)' : ''}
      GROUP BY subtree.ancestor_id
    )
    SELECT d.id AS folderId,d.title,counts.count
    FROM counts JOIN review_decks d ON d.id=counts.folderId JOIN tree ON tree.id=d.id
    WHERE counts.count>=? ORDER BY tree.path`)
    .all(...(cutoffs.length ? [JSON.stringify(cutoffs)] : []), minReviews) as Array<{
    folderId: string;
    title: string;
    count: number;
  }>;
}

export function queryOptimizationGlobalCount(
  repository: OptimizationCountReader,
  reviewHistoryFrom: string,
  trainingHistory: string,
  cutoff = 0,
): number {
  const rows = repository
    .query(
      `SELECT count(*) AS count ${reviewHistoryFrom} WHERE ${trainingHistory} ${cutoff > 0 ? 'AND l.reviewed_at>=?' : ''}`,
    )
    .all(...(cutoff > 0 ? [cutoff] : [])) as Array<{ count: number }>;
  return Number(rows[0]?.count ?? 0);
}

export function queryOptimizationRows(
  repository: TrainingReader,
  reviewHistoryFrom: string,
  conditions: string[],
  args: Array<string | number>,
  limit: number,
): Iterable<OptimizationRow> {
  return repository
    .query(`SELECT l.node_id,l.reviewed_at,l.rating,l.before_state,l.details
    ${reviewHistoryFrom} WHERE ${conditions.join(' AND ')}
    ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT ?`)
    .iterate(...args, limit) as Iterable<OptimizationRow>;
}

export function queryRetentionReportRows(
  repository: RetentionReader,
  reviewHistoryFrom: string,
  conditions: string[],
  args: Array<string | number>,
): RetentionReportRow[] {
  return repository
    .query(`SELECT l.reviewed_at AS at,l.rating AS rating,
      json_extract(l.before_state,'$.lastReviewAt') AS lastReview,
      CAST(json_extract(l.details,'$.anki.lastIvl') AS REAL) AS ankiLastIvl,
      json_extract(l.details,'$.anki.type') AS ankiType,
      CAST(json_extract(l.after_state,'$.difficulty') AS REAL) AS difficulty
    ${reviewHistoryFrom}
    WHERE ${conditions.join(' AND ')}`)
    .all(...args) as RetentionReportRow[];
}

export type StatisticsReader = ReportReader<
  | `${StudyLock['cte']}SELECT ${string}`
  | 'PRAGMA data_version'
  | `WITH ops AS (${string}) SELECT ${string}`
  | `WITH facts AS${' ' | ' MATERIALIZED '}(${string})
  SELECT ${string}`
  | `WITH ${'windows(lo,hi)' | 'cards(id)'} AS MATERIALIZED (${string})
    SELECT ${string}`,
  'all' | 'get' | 'iterate'
> & { readonly db: { readonly isTransaction: boolean } };

export function queryStatsCacheStamp(repository: StatisticsReader): string {
  try {
    const tc = Number((repository.query('SELECT total_changes() AS c').get() as { c?: number } | undefined)?.c ?? 0);
    const dv = Number(
      (repository.query('PRAGMA data_version').get() as { data_version?: number } | undefined)?.data_version ?? 0,
    );
    return `${tc}:${dv}`;
  } catch {
    return '';
  }
}

/** 必须保持 .iterate() 流式游标与 SQL 侧 finalIntervalDays / stateDueAt 提取，避免大库全表加载 state JSON。 */
export function iterateClozeStatsRows(
  repository: StatisticsReader,
  scope: string,
  args: unknown[],
): Iterable<ClozeStatsRow> {
  return repository
    .query(`SELECT n.id,n.created_at AS createdAt,unixepoch(n.created_at)*1000 AS createdAtMs,
      r.enabled,r.stage,r.due_at AS dueAt,r.buried_until AS buriedUntil,r.day_learning AS dayLearning,
      r.scheduled_days AS scheduledDays,r.stability,r.difficulty,r.last_review_at AS lastReviewAt,
      r.review_deck_id AS reviewDeckId,r.algorithm_version,
      CASE WHEN r.last_review_at IS NOT NULL AND r.stability>0 AND instr(r.state,'stabilityFast')>0 AND json_valid(r.state)
        THEN CASE WHEN json_type(r.state,'$.stabilityFast') IN ('integer','real')
          THEN json_extract(r.state,'$.stabilityFast') END END AS stabilityFast,
      CASE WHEN r.stage>0 AND r.scheduled_days=0 AND instr(r.state,'finalIntervalDays')>0 AND json_valid(r.state) THEN json_extract(r.state,'$.finalIntervalDays') END AS finalIntervalDays,
      CASE WHEN r.stage>0 AND r.due_at IS NULL AND instr(r.state,'dueAt')>0 AND json_valid(r.state) THEN json_extract(r.state,'$.dueAt') END AS stateDueAt
    FROM nodes n
    LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE ${scope} AND n.kind='cloze'`)
    .iterate(...(args as Array<string | number | null>)) as Iterable<ClozeStatsRow>;
}

export function queryActiveFolderIds(repository: StatisticsReader): string[] {
  return (
    repository.query("SELECT id FROM nodes WHERE kind='folder' AND deleted_at IS NULL").all() as Array<{ id: unknown }>
  ).map(row => String(row.id));
}

export function queryReviewCountsByFolder(
  repository: StatisticsReader,
  lock: StudyLock,
  now: number,
  horizon: number,
): FolderReviewCountRow[] {
  const fast = queryMaterializedReviewByFolder(repository, lock, now, horizon);
  if (fast) return fast;
  return repository
    .query(`${lock.cte}SELECT r.folder_id,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage IN(1,3) AND (CASE WHEN COALESCE(r.day_learning,0)=1 THEN r.due_at<=? ELSE r.due_at<=? END) THEN 1 ELSE 0 END) AS learning,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.due_at<=? THEN 1 ELSE 0 END) AS fsrsDue
    FROM review_cards r
    WHERE likely(r.enabled=1) AND r.eligible=1 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause}
    GROUP BY r.folder_id`)
    .all(
      ...(lock.args as Array<string | number | null>),
      now,
      now,
      horizon,
      now,
      now,
      horizon,
      now,
    ) as FolderReviewCountRow[];
}

export function queryReadingCountsByFolder(repository: StatisticsReader, now: number): FolderReadingCountRow[] {
  const fast = queryMaterializedReadingByFolder(repository, now);
  if (fast) return fast;
  return repository
    .query(`SELECT s.folder_id,COUNT(*) AS readingDue
    FROM reading_state s
    WHERE s.enabled=1 AND s.eligible=1 AND s.due_at<=? AND COALESCE(s.buried_until,0)<=?
    GROUP BY s.folder_id`)
    .all(now, now) as FolderReadingCountRow[];
}

export function queryReviewDeckTotals(repository: StatisticsReader): ReviewDeckTotalRow[] {
  return repository
    .query('SELECT review_deck_id AS deckId,total FROM review_deck_totals WHERE total>0')
    .all() as ReviewDeckTotalRow[];
}

export function queryReviewCountsByDeck(
  repository: StatisticsReader,
  lock: StudyLock,
  now: number,
  horizon: number,
): DeckReviewCountRow[] {
  const fast = queryMaterializedReviewByDeck(repository, lock, now, horizon);
  if (fast) return fast;
  return repository
    .query(`${lock.cte}SELECT r.review_deck_id AS deckId,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning,
    SUM(CASE WHEN r.due_at<=? THEN 1 ELSE 0 END) AS due
    FROM review_cards r
    WHERE likely(r.enabled=1) AND r.eligible=1 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause}
    GROUP BY r.review_deck_id`)
    .all(
      ...(lock.args as Array<string | number | null>),
      now,
      now,
      horizon,
      now,
      now,
      horizon,
      now,
    ) as DeckReviewCountRow[];
}

export function queryCardInfoRows(
  repository: StatisticsReader,
  nodeId: string,
  studyChangeSession: string,
  offset: number,
  category?: string,
): {
  reviewRow: CardReviewRow | undefined;
  readingRow: CardReadingRow | undefined;
  total: number;
  historyRows: CardInfoHistoryRow[];
  aggregate: CardInfoAggregateRow;
  totalSeconds: number | null;
  timedReviews: number;
  tags: string[];
  timestamps: { createdAt: unknown; updatedAt: unknown };
} {
  const reviewRow = repository.query('SELECT * FROM review_cards WHERE node_id=?').get(nodeId) as
    | CardReviewRow
    | undefined;
  const readingRow = repository.query('SELECT * FROM reading_state WHERE node_id=?').get(nodeId) as
    | CardReadingRow
    | undefined;
  const { total, historyRows } = queryHistoryPage(repository, nodeId, studyChangeSession, offset, category);
  const aggregate = repository
    .query(`SELECT MIN(CASE WHEN undone_at IS NULL THEN reviewed_at END) AS firstReview,
      MAX(CASE WHEN undone_at IS NULL THEN reviewed_at END) AS lastReview,
      SUM(CASE WHEN undone_at IS NULL THEN 1 ELSE 0 END) AS live
    FROM review_log WHERE node_id=?`)
    .get(nodeId) as CardInfoAggregateRow;
  let timedReviews = 0;
  let totalSeconds: number | null = null;
  try {
    const timeline = repository
      .query(`SELECT SUM(elapsed) AS ms, COUNT(*) AS timed FROM (
        SELECT CASE WHEN json_valid(details) THEN COALESCE(json_extract(details,'$.durationMs'),json_extract(details,'$.anki.time')) END AS elapsed
        FROM review_log WHERE node_id=? AND undone_at IS NULL
      ) WHERE typeof(elapsed) IN ('integer','real') AND elapsed BETWEEN 0 AND 1.7976931348623157e308`)
      .get(nodeId);
    timedReviews = Number(timeline?.timed || 0);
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
    historyRows,
    aggregate,
    totalSeconds,
    timedReviews,
    tags,
    timestamps: { createdAt, updatedAt },
  };
}

export function queryStatisticsSummaryAndForecast(
  repository: StatisticsReader,
  scope: string,
  args: Array<string | number | null>,
  now: number,
  from: number,
  hour: number,
): {
  summary: StatisticsSummaryRow;
  forecast: Array<{ day: string; count: number }>;
  addedRows: Array<{ day: string; count: number }>;
} {
  const summary = repository
    .query(`SELECT count(*) total,
    SUM(CASE WHEN n.kind='cloze' THEN 1 ELSE 0 END) tests,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=1 AND r.stage=0 THEN 1 ELSE 0 END) newCards,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=1 AND r.stage>0 THEN 1 ELSE 0 END) learned,
    SUM(CASE WHEN s.enabled=1 AND(n.kind!='cloze' OR r.enabled=0) THEN 1 ELSE 0 END) pushing,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=0 THEN 1 ELSE 0 END) suspended,
    SUM(CASE WHEN EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='leech') THEN 1 ELSE 0 END) leeches
    FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id WHERE ${scope}`)
    .get(...args) as StatisticsSummaryRow;
  const forecast = repository
    .query(`SELECT date(r.due_at/1000,'unixepoch',?) day,count(*) count FROM review_cards r JOIN nodes n ON n.id=r.node_id LEFT JOIN reading_state s ON s.node_id=n.id
    WHERE ${scope} AND n.kind='cloze' AND r.enabled=1 AND r.stage=2 AND r.due_at<=? GROUP BY day ORDER BY day`)
    .all('-' + hour + ' hours', ...args, now + 3650 * 86400000) as Array<{ day: string; count: number }>;
  const addedRows = repository
    .query(`SELECT date(n.created_at,?) day,count(*) count
    FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id WHERE ${scope} AND unixepoch(n.created_at)*1000>=? GROUP BY day ORDER BY day`)
    .all('-' + hour + ' hours', ...args, from) as Array<{ day: string; count: number }>;
  return { summary, forecast, addedRows };
}

export function queryReadingStatisticsData(
  repository: StatisticsReader,
  input: {
    scope: string;
    args: unknown[];
    now: number;
    shift: string;
    from: number;
    readingEligible: string;
    readingDue: string;
    readingReleaseAt: string;
  },
): {
  summary: ReadingStatisticsSummaryRow;
  actions: Array<{ action: string; count: number }>;
  daily: Array<{ day: string; actions: number; reads: number; done: number }>;
  forecast: Array<{ day: string; count: number }>;
  allReadBuckets: Array<{ bucket: number; action: string; cnt: number }>;
} {
  const { scope, args, now, from, shift, readingEligible, readingDue, readingReleaseAt } = input;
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
    .get(now, now, ...typedArgs) as ReadingStatisticsSummaryRow;
  const actions = repository
    .query(`SELECT l.action,count(*) count ${readingHistory}
    WHERE ${scope} AND l.undone_at IS NULL AND l.reviewed_at BETWEEN ? AND ? GROUP BY l.action`)
    .all(...typedArgs, Math.max(1, from), now) as Array<{ action: string; count: number }>;
  const daily = repository
    .query(`SELECT date(l.reviewed_at/1000,'unixepoch',?) day,count(*) actions,
    SUM(CASE WHEN l.action='read' THEN 1 ELSE 0 END) reads,SUM(CASE WHEN l.action='dismiss' THEN 1 ELSE 0 END) done
    ${readingHistory} WHERE ${scope} AND l.undone_at IS NULL AND l.reviewed_at BETWEEN ? AND ?
    GROUP BY day ORDER BY day`)
    .all(shift, ...typedArgs, Math.max(1, from), now) as Array<{
    day: string;
    actions: number;
    reads: number;
    done: number;
  }>;
  const forecast = repository
    .query(`SELECT date(${readingReleaseAt}/1000,'unixepoch',?) day,count(*) count
    FROM reading_state s JOIN nodes n ON n.id=s.node_id LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE ${scope} AND ${readingEligible} AND ${readingReleaseAt}<=?
    GROUP BY day ORDER BY day`)
    .all(shift, ...typedArgs, now + 3650 * 86400000) as Array<{ day: string; count: number }>;
  const allReadBuckets = repository
    .query(`SELECT CAST(l.reviewed_at/900000 AS INTEGER) AS bucket,l.action,COUNT(*) AS cnt ${readingHistory}
    WHERE ${scope} AND l.undone_at IS NULL AND l.reviewed_at BETWEEN 1 AND ? GROUP BY bucket,l.action`)
    .all(...typedArgs, now) as Array<{ bucket: number; action: string; cnt: number }>;
  return { summary, actions, daily, forecast, allReadBuckets };
}

export function querySimulationData(
  repository: StatisticsReader,
  lock: StudyLock,
  scope: { filter: string; args: unknown[] },
  validRecall: string,
): { rows: SimulationCardRow[]; history: SimulationHistoryRow[] } {
  const rows = repository
    .query(`${lock.cte}SELECT n.id,r.state,MAX(r.due_at,COALESCE(r.buried_until,0)) AS due_at,r.stage,r.algorithm_version,r.review_deck_id FROM review_cards r JOIN nodes n ON n.id=r.node_id
    WHERE r.enabled=1 AND n.kind='cloze' AND n.deleted_at IS NULL AND ${lock.clause} ${scope.filter}`)
    .all(
      ...(lock.args as Array<string | number | null>),
      ...(scope.args as Array<string | number | null>),
    ) as SimulationCardRow[];
  const history = repository
    .query(`SELECT r.review_deck_id,l.rating,COUNT(*) AS count
    FROM review_log l JOIN nodes n ON n.id=l.node_id JOIN review_cards r ON r.node_id=n.id
    WHERE n.kind='cloze' AND n.deleted_at IS NULL AND l.undone_at IS NULL AND ${validRecall} ${scope.filter}
    GROUP BY r.review_deck_id,l.rating`)
    .all(...(scope.args as Array<string | number | null>)) as SimulationHistoryRow[];
  return { rows, history };
}
