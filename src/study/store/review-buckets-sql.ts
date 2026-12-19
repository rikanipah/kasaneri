/** 从复习事实区分原生评价、筛选复习与缺失耗时，按时间段汇总。 */
import type { StatisticsReader } from './analytics-sql';

// 旧汇总表把筛选复习与重学、缺失时间与零耗时合并。按有效评价一次分组，仅读取紧凑结果。
export function iterateReviewBuckets(repository: StatisticsReader, scope: string, args: unknown[], now: number) {
  const joins =
    (/\br\./.test(scope) ? ' LEFT JOIN review_cards r ON r.node_id=n.id' : '') +
    (/\bs\./.test(scope) ? ' LEFT JOIN reading_state s ON s.node_id=n.id' : '');
  return repository
    .query(`WITH facts AS (
    SELECT CAST(l.reviewed_at/900000 AS INTEGER) AS bucket,(l.reviewed_at%900000<1000) AS firstSecond,l.rating,
      CASE WHEN json_valid(l.details) THEN CAST(json_extract(l.details,'$.anki.type') AS INTEGER) END AS kind,
      CASE WHEN json_valid(l.details) THEN CAST(json_extract(l.details,'$.anki.factor') AS REAL) END AS factor,
      l.before_stage, l.last_interval,
      CASE WHEN json_valid(l.details) THEN CASE
        WHEN json_type(l.details,'$.durationMs') IN ('integer','real') THEN json_extract(l.details,'$.durationMs')
        WHEN COALESCE(json_type(l.details,'$.durationMs'),'null')='null'
          AND json_type(l.details,'$.anki.time') IN ('integer','real') THEN json_extract(l.details,'$.anki.time')
      END END AS elapsed
    FROM review_log l JOIN nodes n ON n.id=l.node_id ${joins}
    WHERE l.undone_at IS NULL AND l.reviewed_at BETWEEN 1 AND ? AND l.rating IN (1,2,3,4) AND ${scope}
  )
  SELECT bucket,firstSecond,rating,
    CASE kind WHEN 0 THEN 1 WHEN 1 THEN 2 WHEN 2 THEN 3 WHEN 3 THEN 4 ELSE before_stage END AS stage,
    CASE WHEN last_interval>=21 THEN 2 WHEN last_interval>=1 THEN 1 ELSE 0 END AS ivlBand,
    COUNT(*) AS cnt,
    SUM(CASE WHEN elapsed BETWEEN 0 AND 1.7976931348623157e308 THEN CAST(elapsed AS REAL) ELSE 0 END) AS durMs,
    MAX(CASE WHEN elapsed BETWEEN 0 AND 1.7976931348623157e308 THEN 0 ELSE 1 END) AS missingTime
  FROM facts WHERE kind IS NULL OR kind IN (0,1,2) OR (kind=3 AND COALESCE(factor,-1)<>0)
  GROUP BY bucket,rating,stage,ivlBand,firstSecond`)
    .iterate(now, ...(args as Array<string | number | null>)) as Iterable<{
    bucket: number;
    firstSecond: number;
    rating: number;
    stage: number;
    ivlBand: number;
    cnt: number;
    durMs: number;
    missingTime: number;
  }>;
}
