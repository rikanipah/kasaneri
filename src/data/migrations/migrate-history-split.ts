/** 把只追加的历史大表迁入同目录 history.sqlite，热库只保留核心表。 */
import type { Repository } from '../database';
import { inHistory } from './schema-location';

interface HistoryTable {
  name: string;
  columns: string[];
  create: string;
}

/**
 * 跨 `ATTACH` 库既不能建外键也不能建跨库触发器，因此这些表在建表时不带
 * `REFERENCES`，由仓储写入函数在同一事务内保证引用完整性。
 */
const HISTORY_TABLES: HistoryTable[] = [
  {
    name: 'review_log',
    columns: [
      'event_id',
      'node_id',
      'reviewed_at',
      'rating',
      'algorithm_version',
      'before_state',
      'after_state',
      'details',
      'undone_at',
      'before_stage',
      'last_interval',
      'duration_ms',
    ],
    create: `CREATE TABLE IF NOT EXISTS hist.review_log(
      event_id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      reviewed_at INTEGER NOT NULL,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 4),
      algorithm_version TEXT NOT NULL,
      before_state TEXT NOT NULL,
      after_state TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}',
      undone_at INTEGER,
      before_stage INTEGER NOT NULL DEFAULT 0,
      last_interval REAL NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );`,
  },
  {
    name: 'reading_log',
    columns: ['event_id', 'node_id', 'reviewed_at', 'action', 'before_state', 'after_state', 'undone_at'],
    create: `CREATE TABLE IF NOT EXISTS hist.reading_log(
      event_id TEXT PRIMARY KEY,
      node_id TEXT NOT NULL,
      reviewed_at INTEGER NOT NULL,
      action TEXT NOT NULL,
      before_state TEXT NOT NULL,
      after_state TEXT NOT NULL,
      undone_at INTEGER
    );`,
  },
  {
    name: 'study_operations',
    columns: ['event_id', 'session_id', 'node_id', 'kind', 'reviewed_at', 'before_state', 'after_state', 'undone_at'],
    create: `CREATE TABLE IF NOT EXISTS hist.study_operations(
      event_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      reviewed_at INTEGER NOT NULL,
      before_state TEXT NOT NULL,
      after_state TEXT NOT NULL,
      undone_at INTEGER
    );`,
  },
  {
    name: 'anki_review_log',
    columns: ['source_key', 'review_id', 'card_id', 'node_id', 'reviewed_at', 'raw'],
    create: `CREATE TABLE IF NOT EXISTS hist.anki_review_log(
      source_key TEXT NOT NULL,
      review_id TEXT NOT NULL,
      card_id TEXT NOT NULL,
      node_id TEXT,
      reviewed_at INTEGER NOT NULL,
      raw TEXT NOT NULL,
      PRIMARY KEY(source_key,review_id)
    );`,
  },
  {
    name: 'review_log_node_rollup',
    columns: ['node_id', 'bucket', 'rating', 'stage', 'ivl_band', 'cnt', 'dur_ms'],
    create: `CREATE TABLE IF NOT EXISTS hist.review_log_node_rollup(
      node_id TEXT NOT NULL,
      bucket INTEGER NOT NULL,
      rating INTEGER NOT NULL,
      stage INTEGER NOT NULL,
      ivl_band INTEGER NOT NULL,
      cnt INTEGER NOT NULL DEFAULT 0,
      dur_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(node_id,bucket,rating,stage,ivl_band)
    ) WITHOUT ROWID;`,
  },
  {
    name: 'review_log_global_rollup',
    columns: ['bucket', 'rating', 'stage', 'ivl_band', 'cnt', 'dur_ms'],
    create: `CREATE TABLE IF NOT EXISTS hist.review_log_global_rollup(
      bucket INTEGER NOT NULL,
      rating INTEGER NOT NULL,
      stage INTEGER NOT NULL,
      ivl_band INTEGER NOT NULL,
      cnt INTEGER NOT NULL DEFAULT 0,
      dur_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(bucket,rating,stage,ivl_band)
    ) WITHOUT ROWID;`,
  },
];

const HISTORY_INDEXES = `
  CREATE INDEX IF NOT EXISTS hist.review_log_card_time ON review_log(node_id,reviewed_at);
  CREATE INDEX IF NOT EXISTS hist.review_log_time ON review_log(reviewed_at,node_id) WHERE undone_at IS NULL;
  CREATE INDEX IF NOT EXISTS hist.idx_review_log_stats
    ON review_log(reviewed_at,node_id,rating,before_stage,last_interval,duration_ms) WHERE undone_at IS NULL;
  CREATE INDEX IF NOT EXISTS hist.reading_log_node_time ON reading_log(node_id,reviewed_at);
  CREATE INDEX IF NOT EXISTS hist.idx_reading_log_stats
    ON reading_log(reviewed_at,node_id,action) WHERE undone_at IS NULL;
  CREATE INDEX IF NOT EXISTS hist.study_session_operations ON study_operations(session_id,reviewed_at);
  CREATE INDEX IF NOT EXISTS hist.study_node_operations ON study_operations(node_id,session_id,reviewed_at);
  CREATE INDEX IF NOT EXISTS hist.anki_review_card_time ON anki_review_log(source_key,card_id,reviewed_at);
`;

const REVIEW_LOG_METRIC_ASSIGN = `
  before_stage=COALESCE(
    CASE WHEN json_valid(before_state) THEN CAST(json_extract(before_state,'$.state') AS INTEGER) END,
    CASE WHEN json_valid(details) THEN CASE CAST(json_extract(details,'$.anki.type') AS INTEGER)
      WHEN 0 THEN 1 WHEN 1 THEN 2 WHEN 2 THEN 3 WHEN 3 THEN 4 WHEN 4 THEN 4 WHEN 5 THEN 5 END END,
    0
  ),
  last_interval=CASE
    WHEN json_valid(details) AND json_extract(details,'$.anki.lastIvl') IS NOT NULL THEN
      CASE WHEN CAST(json_extract(details,'$.anki.lastIvl') AS REAL)<0
        THEN -CAST(json_extract(details,'$.anki.lastIvl') AS REAL)/86400.0
        ELSE CAST(json_extract(details,'$.anki.lastIvl') AS REAL) END
    WHEN json_valid(before_state) THEN
      CAST(COALESCE(json_extract(before_state,'$.finalIntervalDays'),json_extract(before_state,'$.scheduledDays'),0) AS REAL)
    ELSE 0 END,
  duration_ms=CASE WHEN json_valid(details) THEN
    CAST(COALESCE(json_extract(details,'$.durationMs'),json_extract(details,'$.anki.time'),0) AS INTEGER)
    ELSE 0 END`;

const HISTORY_TRIGGERS = `
  DROP TRIGGER IF EXISTS hist.review_log_metrics_insert;
  CREATE TRIGGER hist.review_log_metrics_insert AFTER INSERT ON review_log BEGIN
    UPDATE review_log SET ${REVIEW_LOG_METRIC_ASSIGN} WHERE event_id=NEW.event_id;
    INSERT INTO review_log_node_rollup(node_id,bucket,rating,stage,ivl_band,cnt,dur_ms)
      SELECT l.node_id,CAST(l.reviewed_at/900000 AS INTEGER),l.rating,COALESCE(l.before_stage,0),
        CASE WHEN COALESCE(l.last_interval,0)>=21 THEN 2 WHEN COALESCE(l.last_interval,0)>=1 THEN 1 ELSE 0 END,
        1,MIN(MAX(COALESCE(l.duration_ms,0),0),3600000)
      FROM review_log l WHERE l.event_id=NEW.event_id AND l.undone_at IS NULL
      ON CONFLICT(node_id,bucket,rating,stage,ivl_band) DO UPDATE SET
        cnt=cnt+excluded.cnt,dur_ms=dur_ms+excluded.dur_ms;
    INSERT INTO review_log_global_rollup(bucket,rating,stage,ivl_band,cnt,dur_ms)
      SELECT CAST(l.reviewed_at/900000 AS INTEGER),l.rating,COALESCE(l.before_stage,0),
        CASE WHEN COALESCE(l.last_interval,0)>=21 THEN 2 WHEN COALESCE(l.last_interval,0)>=1 THEN 1 ELSE 0 END,
        1,MIN(MAX(COALESCE(l.duration_ms,0),0),3600000)
      FROM review_log l WHERE l.event_id=NEW.event_id AND l.undone_at IS NULL
      ON CONFLICT(bucket,rating,stage,ivl_band) DO UPDATE SET
        cnt=cnt+excluded.cnt,dur_ms=dur_ms+excluded.dur_ms;
  END;

  DROP TRIGGER IF EXISTS hist.review_log_rollup_undo;
  CREATE TRIGGER hist.review_log_rollup_undo AFTER UPDATE OF undone_at ON review_log
  WHEN (OLD.undone_at IS NULL)<>(NEW.undone_at IS NULL) BEGIN
    INSERT INTO review_log_node_rollup(node_id,bucket,rating,stage,ivl_band,cnt,dur_ms)
      VALUES(
        NEW.node_id,CAST(NEW.reviewed_at/900000 AS INTEGER),NEW.rating,COALESCE(NEW.before_stage,0),
        CASE WHEN COALESCE(NEW.last_interval,0)>=21 THEN 2 WHEN COALESCE(NEW.last_interval,0)>=1 THEN 1 ELSE 0 END,
        CASE WHEN NEW.undone_at IS NULL THEN 1 ELSE -1 END,
        (CASE WHEN NEW.undone_at IS NULL THEN 1 ELSE -1 END)*MIN(MAX(COALESCE(NEW.duration_ms,0),0),3600000)
      )
      ON CONFLICT(node_id,bucket,rating,stage,ivl_band) DO UPDATE SET
        cnt=cnt+excluded.cnt,dur_ms=dur_ms+excluded.dur_ms;
    INSERT INTO review_log_global_rollup(bucket,rating,stage,ivl_band,cnt,dur_ms)
      VALUES(
        CAST(NEW.reviewed_at/900000 AS INTEGER),NEW.rating,COALESCE(NEW.before_stage,0),
        CASE WHEN COALESCE(NEW.last_interval,0)>=21 THEN 2 WHEN COALESCE(NEW.last_interval,0)>=1 THEN 1 ELSE 0 END,
        CASE WHEN NEW.undone_at IS NULL THEN 1 ELSE -1 END,
        (CASE WHEN NEW.undone_at IS NULL THEN 1 ELSE -1 END)*MIN(MAX(COALESCE(NEW.duration_ms,0),0),3600000)
      )
      ON CONFLICT(bucket,rating,stage,ivl_band) DO UPDATE SET
        cnt=cnt+excluded.cnt,dur_ms=dur_ms+excluded.dur_ms;
  END;

  DROP TRIGGER IF EXISTS hist.review_log_rollup_delete;
  CREATE TRIGGER hist.review_log_rollup_delete AFTER DELETE ON review_log
  WHEN OLD.undone_at IS NULL BEGIN
    UPDATE review_log_node_rollup
      SET cnt=cnt-1,dur_ms=dur_ms-MIN(MAX(COALESCE(OLD.duration_ms,0),0),3600000)
      WHERE node_id=OLD.node_id AND bucket=CAST(OLD.reviewed_at/900000 AS INTEGER)
        AND rating=OLD.rating AND stage=COALESCE(OLD.before_stage,0)
        AND ivl_band=(CASE WHEN COALESCE(OLD.last_interval,0)>=21 THEN 2 WHEN COALESCE(OLD.last_interval,0)>=1 THEN 1 ELSE 0 END);
    UPDATE review_log_global_rollup
      SET cnt=cnt-1,dur_ms=dur_ms-MIN(MAX(COALESCE(OLD.duration_ms,0),0),3600000)
      WHERE bucket=CAST(OLD.reviewed_at/900000 AS INTEGER)
        AND rating=OLD.rating AND stage=COALESCE(OLD.before_stage,0)
        AND ivl_band=(CASE WHEN COALESCE(OLD.last_interval,0)>=21 THEN 2 WHEN COALESCE(OLD.last_interval,0)>=1 THEN 1 ELSE 0 END);
  END;

`;

const mainTable = "SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=?";
type MainTableReader = {
  readonly query: (sql: typeof mainTable) => Pick<ReturnType<Repository['query']>, 'get'>;
};
function mainTableExists(repository: MainTableReader, name: string): boolean {
  return Boolean(repository.query(mainTable).get(name));
}

/**
 * 旧版本号意味着资料库需要按历史顺序重放迁移，而这些迁移只能在 main 上操作，
 * 因此先把历史表搬回 main，等 v45 再统一迁走。
 */
export function restoreHistoryToMain(repository: Repository): void {
  if (!inHistory(repository, 'review_log')) return;
  repository.transaction(() => {
    for (const table of HISTORY_TABLES) {
      if (!inHistory(repository, table.name)) continue;
      if (mainTableExists(repository, table.name)) continue;
      repository.db.exec(table.create.replace('hist.' + table.name, 'main.' + table.name));
      const columns = table.columns.join(',');
      repository.db.exec(`INSERT INTO main.${table.name}(${columns}) SELECT ${columns} FROM hist.${table.name}`);
      repository.db.exec(`DROP TABLE hist.${table.name}`);
    }
  });
}

/**
 * 旧版本号意味着资料库需要按历史顺序重放迁移，而这些迁移只能在 main 上操作，
 * 因此先把历史表搬回 main，等 v45 再统一迁走。
 */

/** 把只追加的历史大表迁入 history.sqlite，热库只保留核心表。 */
export function migrateHistorySplit(repository: Repository, version: number): void {
  if (version >= 45) return;
  repository.transaction(() => {
    for (const table of HISTORY_TABLES) {
      repository.db.exec(table.create);
      if (!mainTableExists(repository, table.name)) continue;
      const moved = Number(repository.query(`SELECT COUNT(*) AS n FROM hist.${table.name}`).get()!.n);
      if (!moved) {
        const columns = table.columns.join(',');
        repository.db.exec(`INSERT INTO hist.${table.name}(${columns}) SELECT ${columns} FROM main.${table.name}`);
      }
      repository.db.exec(`DROP TABLE main.${table.name}`);
    }
    repository.db.exec(HISTORY_INDEXES);
    backfillAnkiMetrics(repository);
    repository.db.exec(HISTORY_TRIGGERS);
    repository.db.exec('PRAGMA user_version=45');
  });
}

// 已分库的旧资料库不再执行 v45 迁移。只识别本程序旧版映射，避免反复扫描历史。
export function repairAnkiMetrics(repository: Repository) {
  const legacy = () => {
    const sql = repository
      .query("SELECT sql FROM hist.sqlite_schema WHERE type='trigger' AND name='review_log_metrics_insert'")
      .get()?.sql;
    return typeof sql === 'string' && sql.includes("THEN CAST(json_extract(details,'$.anki.type') AS INTEGER) END");
  };
  if (!legacy()) return;
  repository.transaction(() => {
    if (!legacy()) return;
    backfillAnkiMetrics(repository);
    repository.db.exec(HISTORY_TRIGGERS);
  });
}

function backfillAnkiMetrics(repository: Repository) {
  const changed = repository
    .query(`UPDATE hist.review_log SET ${REVIEW_LOG_METRIC_ASSIGN}
    WHERE CASE WHEN json_valid(details) THEN json_type(details,'$.anki.type') IS NOT NULL ELSE 0 END`)
    .run().changes;
  if (!changed) return;
  repository.db.exec(`DELETE FROM hist.review_log_node_rollup;
      DELETE FROM hist.review_log_global_rollup;

      INSERT INTO hist.review_log_node_rollup(node_id,bucket,rating,stage,ivl_band,cnt,dur_ms)
        SELECT node_id,CAST(reviewed_at/900000 AS INTEGER),rating,COALESCE(before_stage,0),
          CASE WHEN COALESCE(last_interval,0)>=21 THEN 2 WHEN COALESCE(last_interval,0)>=1 THEN 1 ELSE 0 END,
          COUNT(*),SUM(MIN(MAX(COALESCE(duration_ms,0),0),3600000))
        FROM hist.review_log WHERE undone_at IS NULL
        GROUP BY node_id,CAST(reviewed_at/900000 AS INTEGER),rating,COALESCE(before_stage,0),
          CASE WHEN COALESCE(last_interval,0)>=21 THEN 2 WHEN COALESCE(last_interval,0)>=1 THEN 1 ELSE 0 END;

      INSERT INTO hist.review_log_global_rollup(bucket,rating,stage,ivl_band,cnt,dur_ms)
        SELECT bucket,rating,stage,ivl_band,SUM(cnt),SUM(dur_ms)
        FROM hist.review_log_node_rollup
        GROUP BY bucket,rating,stage,ivl_band;`);
}
