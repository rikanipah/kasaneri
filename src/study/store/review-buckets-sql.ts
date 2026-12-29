/** 从复习事实区分原生评价、筛选复习与缺失耗时，按时间段汇总。 */
import type { StatisticsReader } from './analytics-sql';

// 物化紧凑整数事实列避免 SQLite 反复内联展开多次 json_valid / json_extract，同时对标准 Anki 载荷走 O(1) 校验快径。
export function iterateReviewBuckets(repository: StatisticsReader, scope: string, args: unknown[], now: number) {
  const joins =
    (/\br\./.test(scope) ? ' LEFT JOIN review_cards r ON r.node_id=n.id' : '') +
    (/\bs\./.test(scope) ? ' LEFT JOIN reading_state s ON s.node_id=n.id' : '');
  return repository
    .query(`WITH facts AS MATERIALIZED (
    SELECT CAST(l.reviewed_at/900000 AS INTEGER) AS bucket,(l.reviewed_at%900000<1000) AS firstSecond,l.rating,
      CASE
        WHEN instr(l.details,'"anki"')=0 THEN l.before_stage
        WHEN instr(l.details,',"type":1}}')>0 AND instr(l.details,'{"sourceKey":"')=1 THEN 2
        WHEN instr(l.details,',"type":0}}')>0 AND instr(l.details,'{"sourceKey":"')=1 THEN 1
        WHEN instr(l.details,',"type":2}}')>0 AND instr(l.details,'{"sourceKey":"')=1 THEN 3
        WHEN json_valid(l.details) THEN CASE CAST(json_extract(l.details,'$.anki.type') AS INTEGER)
          WHEN 0 THEN 1 WHEN 1 THEN 2 WHEN 2 THEN 3
          WHEN 3 THEN CASE WHEN COALESCE(CAST(json_extract(l.details,'$.anki.factor') AS REAL),-1)<>0 THEN 4 ELSE -1 END
          ELSE CASE WHEN json_extract(l.details,'$.anki.type') IS NULL THEN l.before_stage ELSE -1 END
        END
        ELSE l.before_stage
      END AS stage,
      CASE WHEN l.last_interval>=21 THEN 2 WHEN l.last_interval>=1 THEN 1 ELSE 0 END AS ivlBand,
      CASE
        WHEN l.details='{}' THEN NULL
        WHEN l.duration_ms>0 AND instr(l.details,'{"sourceKey":"')=1 AND instr(l.details,'"durationMs"')=0
          AND instr(l.details,',"time":'||l.duration_ms||',')>0 THEN CAST(l.duration_ms AS REAL)
        WHEN l.details GLOB '{"durationMs":[0-9]*}' AND length(l.details)>15 THEN CAST(substr(l.details,15,length(l.details)-15) AS REAL)
        WHEN (instr(l.details,'"durationMs"')>0 OR instr(l.details,'"anki"')>0) AND json_valid(l.details) THEN CASE
          WHEN json_type(l.details,'$.durationMs') IN ('integer','real') THEN json_extract(l.details,'$.durationMs')
          WHEN COALESCE(json_type(l.details,'$.durationMs'),'null')='null'
            AND json_type(l.details,'$.anki.time') IN ('integer','real') THEN json_extract(l.details,'$.anki.time')
        END
      END AS elapsed
    FROM review_log l JOIN nodes n ON n.id=l.node_id ${joins}
    WHERE l.undone_at IS NULL AND l.reviewed_at BETWEEN 1 AND ? AND l.rating IN (1,2,3,4) AND ${scope}
  )
  SELECT bucket,firstSecond,rating,stage,ivlBand,
    COUNT(*) AS cnt,
    SUM(CASE WHEN elapsed BETWEEN 0 AND 1.7976931348623157e308 THEN CAST(elapsed AS REAL) ELSE 0 END) AS durMs,
    SUM(CASE WHEN elapsed BETWEEN 0 AND 1.7976931348623157e308 THEN 0 ELSE 1 END) AS missingTime
  FROM facts WHERE stage>=0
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
