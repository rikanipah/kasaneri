/** 同步操作存储：事件索引触发器、操作日志、排程读写与挂起队列 SQL。 */
import { shareReview } from './history-export';
export { readReviewLogRows, readReadingLogRows, readHistoryEventIds, readDiscardedEventIds } from './history-export';
import type { StatementSync } from 'node:sqlite';

import type {
  LatestLocalOpRow,
  ReadingLogRow,
  ReadingStateRow,
  ReviewCardRow,
  ReviewLogRow,
  StudyChangeRow,
} from './sql-rows';

export type { LatestLocalOpRow, ReadingLogRow, ReadingStateRow, ReviewCardRow, ReviewLogRow, StudyChangeRow };

/** 阅读排程行：reading_state 的同步读取投影。 */
export type ReadingScheduleRow = {
  enabled: number;
  due_at: number;
  interval_ms: number;
  reps: number;
  last_read_at: number | null;
};

/** 复习排程行：review_cards 的同步读取投影。 */
export type ReviewScheduleRow = {
  enabled: number;
  due_at: number;
  stage: number;
  state: string;
  algorithm_version: string;
  day_learning?: number;
};

/** 只用 query 方法的数据库门面：Repository 与低层连接都可传入。 */
export type SqlQuery = { query: (sql: string) => StatementSync };

export type DeltaRow = {
  seq: number;
  source: string;
  old_id: string | null;
  new_id: string | null;
  old_session: string | null;
  new_session: string | null;
};

export function isInTransaction(db: SqlQuery & { db: { isTransaction: boolean } }): boolean {
  return db.db.isTransaction;
}

export function readDataVersion(db: SqlQuery): number {
  return Number(db.query('PRAGMA main.data_version').get()!.data_version);
}

export function installEventIndexRevision(db: SqlQuery & { db: DatabaseSyncLike }): void {
  db.db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS sync_event_index_revision(
      history INTEGER NOT NULL,memory INTEGER NOT NULL,retired INTEGER NOT NULL);
    INSERT INTO temp.sync_event_index_revision SELECT 0,0,0
      WHERE NOT EXISTS(SELECT 1 FROM temp.sync_event_index_revision);
  `);
}

export function installEventIndexDelta(db: SqlQuery & { db: DatabaseSyncLike }, delta: string): void {
  db.db.exec(`
    CREATE TEMP TABLE IF NOT EXISTS ${delta}(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL,
      old_id TEXT,
      new_id TEXT,
      old_session TEXT,
      new_session TEXT);
  `);
}

type DatabaseSyncLike = { exec(sql: string): void };

type IndexColumn = {
  source: string;
  delta: string;
  columns: string[];
};

/** 安装事件索引的版本计数与增量采集触发器：表结构变化时计数自增，编号变更时记入增量表。 */
export function installEventIndexTriggers(
  db: SqlQuery & { db: DatabaseSyncLike },
  serial: number,
  delta: string,
  tables: Record<string, IndexColumn>,
): void {
  for (const [table, { source, delta: deltaSource, columns }] of Object.entries(tables)) {
    const changed = columns.map(column => `NEW.${column} IS NOT OLD.${column}`).join(' OR ');
    for (const action of ['INSERT', 'DELETE', 'UPDATE']) {
      const condition = action === 'UPDATE' ? `WHEN ${changed}` : '';
      db.db.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS index_revision_${table}_${action}
        AFTER ${action} ON ${table} ${condition} BEGIN
          UPDATE sync_event_index_revision SET ${source}=${source}+1;
        END;
      `);

      const sessionColumn = table === 'study_operations';
      const review = table === 'review_log';
      const visibleId = (scope: string) =>
        review ? `CASE WHEN ${shareReview(scope + '.')} THEN ${scope}.event_id END` : `${scope}.event_id`;
      const deltaCondition =
        action === 'UPDATE'
          ? `WHEN ${visibleId('NEW')} IS NOT ${visibleId('OLD')}${sessionColumn ? ' OR NEW.session_id IS NOT OLD.session_id' : ''}`
          : '';
      const values =
        action === 'INSERT'
          ? `NULL,${visibleId('NEW')},NULL,${sessionColumn ? 'NEW.session_id' : 'NULL'}`
          : action === 'DELETE'
            ? `${visibleId('OLD')},NULL,${sessionColumn ? 'OLD.session_id' : 'NULL'},NULL`
            : `${visibleId('OLD')},${visibleId('NEW')},${sessionColumn ? 'OLD.session_id' : 'NULL'},${sessionColumn ? 'NEW.session_id' : 'NULL'}`;

      db.db.exec(`
        CREATE TEMP TRIGGER IF NOT EXISTS index_delta_${serial}_${table}_${action}
        AFTER ${action} ON ${table} ${deltaCondition} BEGIN
          INSERT INTO ${delta}(source,old_id,new_id,old_session,new_session)
          VALUES('${deltaSource}',${values});
        END;
      `);
    }
  }
}

export function readEventIndexRevision(db: SqlQuery): { history: number; memory: number; retired: number } {
  return db.query('SELECT history,memory,retired FROM temp.sync_event_index_revision').get() as {
    history: number;
    memory: number;
    retired: number;
  };
}

export function maxDeltaSeq(db: SqlQuery, delta: string): number {
  return Number(
    (db.query(`SELECT MAX(seq) AS seq FROM temp.${delta}`).get() as { seq: number | null } | undefined)?.seq ?? 0,
  );
}

export function readDeltaRows(db: SqlQuery, delta: string, oldest: number): DeltaRow[] {
  return db
    .query(`SELECT seq,source,old_id,new_id,old_session,new_session
      FROM temp.${delta} WHERE seq>? ORDER BY seq`)
    .all(oldest) as unknown as DeltaRow[];
}

export function deleteDeltaRows(db: SqlQuery, delta: string, seq: number): void {
  db.query(`DELETE FROM temp.${delta} WHERE seq<=?`).run(seq);
}

export function rememberDiscardedStudyEvent(db: SqlQuery, id: string, nodeId: string): void {
  db.query(`INSERT OR IGNORE INTO sync_discarded_events(event_id,node_id)
    SELECT ?1,?2 WHERE NOT EXISTS(SELECT 1 FROM review_log WHERE event_id=?1)
      AND NOT EXISTS(SELECT 1 FROM reading_log WHERE event_id=?1)
      AND NOT EXISTS(SELECT 1 FROM study_operations WHERE event_id=?1)`).run(id, nodeId);
}

export function deleteSetting(db: SqlQuery, key: string): void {
  db.query('DELETE FROM settings WHERE key=?').run(key);
}

export function insertPendingOpSetting(db: SqlQuery, key: string, value: string): void {
  db.query('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)').run(key, value);
}

export function readLatestLocalOp(
  db: SqlQuery,
  table: 'review_log' | 'reading_log',
  nodeId: string,
  localAt: number,
  opId: string,
): LatestLocalOpRow | undefined {
  return db
    .query(`SELECT * FROM ${table}
      WHERE node_id=? AND reviewed_at=? AND undone_at IS NULL AND event_id<>?
      ORDER BY event_id DESC LIMIT 1`)
    .get(nodeId, localAt, opId) as LatestLocalOpRow | undefined;
}

export function isNodeStudyReady(db: SqlQuery, table: 'review_cards' | 'reading_state', nodeId: string): boolean {
  return Boolean(
    db
      .query(`SELECT 1 FROM nodes n JOIN ${table} s ON s.node_id=n.id
      WHERE n.id=?`)
      .get(nodeId),
  );
}

export function isPurgedForSync(db: SqlQuery, nodeId: string): boolean {
  return Boolean(
    db
      .query(`SELECT 1 FROM trash t WHERE t.node_id=? AND t.purged_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=t.node_id)
      AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=t.node_id)`)
      .get(nodeId),
  );
}

export function insertReviewLog(
  db: SqlQuery,
  eventId: string,
  nodeId: string,
  reviewedAt: number,
  rating: number,
  algorithmVersion: string,
  beforeState: string,
  afterState: string,
  details: string,
  undoneAt: number | null,
): number {
  return Number(
    db
      .query(`INSERT OR IGNORE INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
        VALUES(?,?,?,?,?,?,?,?,?)`)
      .run(eventId, nodeId, reviewedAt, rating, algorithmVersion, beforeState, afterState, details, undoneAt).changes,
  );
}

export function markReviewLogUndone(db: SqlQuery, eventId: string, undoneAt: number): number {
  return Number(
    db.query('UPDATE review_log SET undone_at=? WHERE event_id=? AND undone_at IS NULL').run(undoneAt, eventId).changes,
  );
}

export function insertReadingLog(
  db: SqlQuery,
  eventId: string,
  nodeId: string,
  reviewedAt: number,
  action: string,
  beforeState: string,
  afterState: string,
  undoneAt: number | null,
): number {
  return Number(
    db
      .query(`INSERT OR IGNORE INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at)
        VALUES(?,?,?,?,?,?,?)`)
      .run(eventId, nodeId, reviewedAt, action, beforeState, afterState, undoneAt).changes,
  );
}

export function markReadingLogUndone(db: SqlQuery, eventId: string, undoneAt: number): number {
  return Number(
    db.query('UPDATE reading_log SET undone_at=? WHERE event_id=? AND undone_at IS NULL').run(undoneAt, eventId)
      .changes,
  );
}

export function readReviewCard(db: SqlQuery, nodeId: string): ReviewCardRow | undefined {
  return db.query('SELECT * FROM review_cards WHERE node_id=?').get(nodeId) as ReviewCardRow | undefined;
}

export function setReviewCardEnabled(db: SqlQuery, nodeId: string, enabled: number): void {
  db.query('UPDATE review_cards SET enabled=?,revision=revision+1 WHERE node_id=?').run(enabled, nodeId);
}

export function updateReviewCard(
  db: SqlQuery,
  nodeId: string,
  state: string,
  stage: number,
  dueAt: number,
  dayLearning: number,
  learningStep: number,
  algorithmVersion: string,
  updatedAt: number,
): boolean {
  return (
    db
      .query(
        `UPDATE review_cards SET state=?,stage=?,due_at=?,day_learning=?,learning_step=?,algorithm_version=?,revision=revision+1,updated_at=? WHERE node_id=?`,
      )
      .run(state, stage, dueAt, dayLearning, learningStep, algorithmVersion, updatedAt, nodeId).changes === 1
  );
}

export function readReadingState(db: SqlQuery, nodeId: string): ReadingStateRow | undefined {
  return db.query('SELECT * FROM reading_state WHERE node_id=?').get(nodeId) as ReadingStateRow | undefined;
}

export function setReadingStateEnabled(db: SqlQuery, nodeId: string, enabled: number, dueAt: number): void {
  db.query('UPDATE reading_state SET enabled=?,due_at=?,revision=revision+1 WHERE node_id=?').run(
    enabled,
    dueAt,
    nodeId,
  );
}

export function updateReadingProgress(
  db: SqlQuery,
  nodeId: string,
  intervalMs: number,
  reps: number,
  lastReadAt: number | null,
): void {
  db.query('UPDATE reading_state SET interval_ms=?,reps=?,last_read_at=? WHERE node_id=?').run(
    intervalMs,
    reps,
    lastReadAt,
    nodeId,
  );
}

export function updateReadingState(
  db: SqlQuery,
  nodeId: string,
  dueAt: number,
  intervalMs: number,
  reps: number,
  lastReadAt: number | null,
  enabled: number,
  readingPosition: number | null,
): void {
  db.query(
    `UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,reading_position=COALESCE(?,reading_position),revision=revision+1 WHERE node_id=?`,
  ).run(dueAt, intervalMs, reps, lastReadAt, enabled, readingPosition, nodeId);
}

export function deleteDiscardedPendingSettings(db: SqlQuery): Array<{ id: string; node_id: string }> {
  return db
    .query(`DELETE FROM settings WHERE key GLOB 'syncPendingOp:*'
      AND (value->>'kind'<>'memory' OR value->>'afterState'->>'scope'='system_card_parent')
      AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=json_extract(value,'$.nodeId'))
      AND EXISTS(SELECT 1 FROM trash t WHERE t.node_id=json_extract(value,'$.nodeId') AND t.purged_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=json_extract(value,'$.nodeId'))
      RETURNING substr(key,15) AS id,json_extract(value,'$.nodeId') AS node_id`)
    .all() as Array<{ id: string; node_id: string }>;
}

export function readPendingSyncOps(db: SqlQuery): Array<{ value: string }> {
  const sql = `SELECT p.value FROM settings p LEFT JOIN nodes n ON n.id=p.value->>'nodeId'
    WHERE p.key GLOB 'syncPendingOp:*' AND CASE p.value->>'kind'
      WHEN 'memory' THEN CASE WHEN p.value->>'afterState'->>'scope' IN ('relation','sibling','prerequisite') THEN
        (n.id IS NOT NULL AND EXISTS(SELECT 1 FROM nodes WHERE id=p.value->>'afterState'->>'b'))
        OR EXISTS(WITH endpoints(id) AS (VALUES (p.value->>'nodeId'),(p.value->>'afterState'->>'b'))
          SELECT 1 FROM endpoints e WHERE NOT EXISTS(SELECT 1 FROM nodes WHERE id=e.id)
            AND NOT EXISTS(SELECT 1 FROM sync_content_pending WHERE node_id=e.id)
            AND (EXISTS(SELECT 1 FROM trash WHERE node_id=e.id AND purged_at IS NOT NULL)
              OR EXISTS(SELECT 1 FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id
                WHERE l.node_id=e.id AND v.value='null')))
        ELSE EXISTS(SELECT 1 FROM nodes WHERE id=p.value->>'afterState'->>'b')
        OR EXISTS(SELECT 1 FROM memory_events WHERE scope='system_card_parent' AND a_id=p.value->>'nodeId'
          AND (updated_at,event_id)>=(p.value->>'reviewedAt',p.value->>'id'))
        OR (NOT EXISTS(SELECT 1 FROM sync_content_pending WHERE node_id=p.value->>'afterState'->>'b')
          AND (EXISTS(SELECT 1 FROM trash WHERE node_id=p.value->>'afterState'->>'b' AND purged_at IS NOT NULL)
            OR EXISTS(SELECT 1 FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id
              WHERE l.node_id=p.value->>'afterState'->>'b' AND v.value='null'))) END
      WHEN 'fsrs' THEN EXISTS(SELECT 1 FROM review_cards WHERE node_id=n.id)
      ELSE EXISTS(SELECT 1 FROM reading_state WHERE node_id=n.id) END
    ORDER BY json_extract(p.value,'$.reviewedAt'),p.rowid LIMIT 5000`;
  return db.query(sql).all() as Array<{ value: string }>;
}

export function readReadingScheduleRow(db: SqlQuery, id: string): ReadingScheduleRow | undefined {
  return db
    .query(`SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state
      WHERE node_id=?`)
    .get(id) as ReadingScheduleRow | undefined;
}

export function readReviewScheduleRow(db: SqlQuery, id: string): ReviewScheduleRow | undefined {
  return db
    .query('SELECT enabled,due_at,stage,state,algorithm_version,day_learning FROM review_cards WHERE node_id=?')
    .get(id) as ReviewScheduleRow | undefined;
}

export function hasNodeTag(db: SqlQuery, id: string, name: string): boolean {
  return Boolean(db.query('SELECT 1 FROM node_tags WHERE node_id=? AND tag=?').get(id, name));
}

export function readDayLearning(
  db: SqlQuery,
  id: string,
  stage: number,
  state: string,
): { day_learning: number } | undefined {
  return db
    .query('SELECT day_learning FROM review_cards WHERE node_id=? AND stage=? AND state=?')
    .get(id, stage, state) as { day_learning: number } | undefined;
}

export function writeReviewCardSchedule(
  db: SqlQuery,
  id: string,
  enabled: number,
  dueAt: number,
  stage: number,
  dayLearning: number,
  learningStep: number,
  state: string,
  algorithmVersion: string,
  updatedAt: number,
): void {
  db.query(
    'UPDATE review_cards SET enabled=?,due_at=?,stage=?,day_learning=?,learning_step=?,state=?,algorithm_version=?,updated_at=?,revision=revision+1 WHERE node_id=?',
  ).run(enabled, dueAt, stage, dayLearning, learningStep, state, algorithmVersion, updatedAt, id);
}

export function writeReadingSchedule(
  db: SqlQuery,
  id: string,
  enabled: number,
  dueAt: number,
  intervalMs: number,
  reps: number,
  lastReadAt: number | null,
): void {
  db.query(
    'UPDATE reading_state SET enabled=?,due_at=?,interval_ms=?,reps=?,last_read_at=?,revision=revision+1 WHERE node_id=?',
  ).run(enabled, dueAt, intervalMs, reps, lastReadAt, id);
}

/** 写入或清除状态标签；on 为 undefined 时保持不动。 */
export function setNodeTag(db: SqlQuery, id: string, name: string, on: boolean | undefined): void {
  if (on === undefined) return;
  if (on) db.query('INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)').run(id, name);
  else db.query('DELETE FROM node_tags WHERE node_id=? AND tag=?').run(id, name);
}

export function insertStudyOperation(
  db: SqlQuery,
  eventId: string,
  sessionId: string,
  nodeId: string,
  reviewedAt: number,
  beforeState: string,
  afterState: string,
): boolean {
  const inserted = db
    .query(`INSERT OR IGNORE INTO study_operations
      (event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,?,?,?,?)`)
    .run(eventId, sessionId, nodeId, 'schedule', reviewedAt, beforeState, afterState).changes;
  return inserted > 0;
}

export function readStudyChangeRows(db: SqlQuery, sessionId: string, ids: string[]): StudyChangeRow[] {
  return db
    .query(`SELECT * FROM study_operations WHERE session_id=? AND event_id IN(SELECT value FROM json_each(?))`)
    .all(sessionId, JSON.stringify(ids)) as StudyChangeRow[];
}

export function markUndoTarget(
  db: SqlQuery,
  table: 'review_log' | 'reading_log',
  targetId: string,
  nodeId: string,
  value: number | null,
): number {
  return Number(
    db.query(`UPDATE ${table} SET undone_at=? WHERE event_id=? AND node_id=?`).run(value, targetId, nodeId).changes,
  );
}

export function markStudyOperationUndone(db: SqlQuery, targetId: string, nodeId: string, value: number | null): void {
  db.query('UPDATE study_operations SET undone_at=? WHERE event_id=? AND node_id=?').run(value, targetId, nodeId);
}

export function readUndoneAt(
  db: SqlQuery,
  table: 'review_log' | 'reading_log',
  eventId: string,
  nodeId: string,
): { undone_at: number | null } | undefined {
  return db.query(`SELECT undone_at FROM ${table} WHERE event_id=? AND node_id=?`).get(eventId, nodeId) as
    | { undone_at: number | null }
    | undefined;
}
