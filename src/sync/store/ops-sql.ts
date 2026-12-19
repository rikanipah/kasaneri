/** 同步操作存储：事件索引触发器、操作日志、排程读写与挂起队列 SQL。 */
import type { DeltaTable } from './event-index-setup';

export { installEventIndexDelta, installEventIndexRevision, installEventIndexTriggers } from './event-index-setup';
export { readDiscardedEventIds, readHistoryEventIds, readReadingLogRows, readReviewLogRows } from './history-export';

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
// 导出事件只读取 SELECT 结果，不暴露执行写入的语句接口。
export type EventRowsReader = { query: (sql: `SELECT ${string}`) => Pick<StatementSync, 'all'> };
// 查询能力绑定到具体 SQL 和取数方式，不能执行任意语句或调用 run。
export type ReadStatement<
  SQL extends `SELECT ${string}` | `WITH ${string}` | 'PRAGMA main.data_version',
  Method extends 'get' | 'all',
> = {
  readonly query: (sql: SQL) => Pick<StatementSync, Method>;
};
export type SelectReader<SQL extends `SELECT ${string}`, Method extends 'get' | 'all'> = ReadStatement<SQL, Method>;
export type WriteStatement<SQL extends string> = {
  readonly query: (sql: SQL) => Pick<StatementSync, 'run'>;
};
export type SqlQuery = { query: (sql: string) => StatementSync };

export type DeltaRow = {
  seq: number;
  source: string;
  old_id: string | null;
  new_id: string | null;
  old_session: string | null;
  new_session: string | null;
};

export function isInTransaction(db: { readonly db: { readonly isTransaction: boolean } }): boolean {
  return db.db.isTransaction;
}

const readDataVersionSql = 'PRAGMA main.data_version';
export function readDataVersion(db: ReadStatement<typeof readDataVersionSql, 'get'>): number {
  return Number(db.query(readDataVersionSql).get()!.data_version);
}

const readEventIndexRevisionSql = 'SELECT history,memory,retired FROM temp.sync_event_index_revision';
export function readEventIndexRevision(db: SelectReader<typeof readEventIndexRevisionSql, 'get'>): {
  history: number;
  memory: number;
  retired: number;
} {
  return db.query(readEventIndexRevisionSql).get() as {
    history: number;
    memory: number;
    retired: number;
  };
}

const maxDeltaSeqSql = (delta: DeltaTable) => `SELECT MAX(seq) AS seq FROM temp.${delta}` as const;
export function maxDeltaSeq(db: SelectReader<ReturnType<typeof maxDeltaSeqSql>, 'get'>, delta: DeltaTable): number {
  return Number((db.query(maxDeltaSeqSql(delta)).get() as { seq: number | null } | undefined)?.seq ?? 0);
}

const readDeltaRowsSql = (delta: DeltaTable) =>
  `SELECT seq,source,old_id,new_id,old_session,new_session
      FROM temp.${delta} WHERE seq>? ORDER BY seq` as const;
export function readDeltaRows(
  db: SelectReader<ReturnType<typeof readDeltaRowsSql>, 'all'>,
  delta: DeltaTable,
  oldest: number,
): DeltaRow[] {
  return db.query(readDeltaRowsSql(delta)).all(oldest) as DeltaRow[];
}

export function deleteDeltaRows(
  db: WriteStatement<`DELETE FROM temp.${DeltaTable} WHERE seq<=?`>,
  delta: DeltaTable,
  seq: number,
): void {
  db.query(`DELETE FROM temp.${delta} WHERE seq<=?`).run(seq);
}

const rememberDiscardedStudyEventSql = `INSERT OR IGNORE INTO sync_discarded_events(event_id,node_id)
    SELECT ?1,?2 WHERE NOT EXISTS(SELECT 1 FROM review_log WHERE event_id=?1)
      AND NOT EXISTS(SELECT 1 FROM reading_log WHERE event_id=?1)
      AND NOT EXISTS(SELECT 1 FROM study_operations WHERE event_id=?1)`;
export function rememberDiscardedStudyEvent(
  db: WriteStatement<typeof rememberDiscardedStudyEventSql>,
  id: string,
  nodeId: string,
): void {
  db.query(rememberDiscardedStudyEventSql).run(id, nodeId);
}

export function deleteSetting<Key extends string>(
  db: { readonly query: (sql: 'DELETE FROM settings WHERE key=?') => { run: (key: Key) => void } },
  key: Key,
): void {
  db.query('DELETE FROM settings WHERE key=?').run(key);
}

const insertPendingSql = 'INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)';
type PendingKey = `syncPendingOp:${string}`;
export function insertPendingOpSetting(
  db: { readonly query: (sql: typeof insertPendingSql) => { run(key: PendingKey, value: string): unknown } },
  key: PendingKey,
  value: string,
): void {
  db.query(insertPendingSql).run(key, value);
}

const readLatestLocalOpSql = (table: 'review_log' | 'reading_log') =>
  `SELECT * FROM ${table}
      WHERE node_id=? AND reviewed_at=? AND undone_at IS NULL AND event_id<>?
      ORDER BY event_id DESC LIMIT 1` as const;
export function readLatestLocalOp(
  db: SelectReader<ReturnType<typeof readLatestLocalOpSql>, 'get'>,
  table: 'review_log' | 'reading_log',
  nodeId: string,
  localAt: number,
  opId: string,
): LatestLocalOpRow | undefined {
  return db.query(readLatestLocalOpSql(table)).get(nodeId, localAt, opId) as LatestLocalOpRow | undefined;
}

const isNodeStudyReadySql = (table: 'review_cards' | 'reading_state') =>
  `SELECT 1 FROM nodes n JOIN ${table} s ON s.node_id=n.id
      WHERE n.id=?` as const;
export function isNodeStudyReady(
  db: SelectReader<ReturnType<typeof isNodeStudyReadySql>, 'get'>,
  table: 'review_cards' | 'reading_state',
  nodeId: string,
): boolean {
  return Boolean(db.query(isNodeStudyReadySql(table)).get(nodeId));
}

const isPurgedForSyncSql = `SELECT 1 FROM trash t WHERE t.node_id=? AND t.purged_at IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=t.node_id)
      AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=t.node_id)`;
export function isPurgedForSync(db: SelectReader<typeof isPurgedForSyncSql, 'get'>, nodeId: string): boolean {
  return Boolean(db.query(isPurgedForSyncSql).get(nodeId));
}

const insertReviewLogSql = `INSERT OR IGNORE INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at)
        VALUES(?,?,?,?,?,?,?,?,?)`;
export function insertReviewLog(
  db: WriteStatement<typeof insertReviewLogSql>,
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
      .query(insertReviewLogSql)
      .run(eventId, nodeId, reviewedAt, rating, algorithmVersion, beforeState, afterState, details, undoneAt).changes,
  );
}

const markReviewLogUndoneSql = 'UPDATE review_log SET undone_at=? WHERE event_id=? AND undone_at IS NULL';
export function markReviewLogUndone(
  db: WriteStatement<typeof markReviewLogUndoneSql>,
  eventId: string,
  undoneAt: number,
): number {
  return Number(db.query(markReviewLogUndoneSql).run(undoneAt, eventId).changes);
}

const insertReadingLogSql = `INSERT OR IGNORE INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state,undone_at)
        VALUES(?,?,?,?,?,?,?)`;
export function insertReadingLog(
  db: WriteStatement<typeof insertReadingLogSql>,
  eventId: string,
  nodeId: string,
  reviewedAt: number,
  action: string,
  beforeState: string,
  afterState: string,
  undoneAt: number | null,
): number {
  return Number(
    db.query(insertReadingLogSql).run(eventId, nodeId, reviewedAt, action, beforeState, afterState, undoneAt).changes,
  );
}

const markReadingLogUndoneSql = 'UPDATE reading_log SET undone_at=? WHERE event_id=? AND undone_at IS NULL';
export function markReadingLogUndone(
  db: WriteStatement<typeof markReadingLogUndoneSql>,
  eventId: string,
  undoneAt: number,
): number {
  return Number(db.query(markReadingLogUndoneSql).run(undoneAt, eventId).changes);
}

const readReviewCardSql = 'SELECT * FROM review_cards WHERE node_id=?';
export function readReviewCard(
  db: SelectReader<typeof readReviewCardSql, 'get'>,
  nodeId: string,
): ReviewCardRow | undefined {
  return db.query(readReviewCardSql).get(nodeId) as ReviewCardRow | undefined;
}

const updateReviewCardSql = `UPDATE review_cards SET state=?,stage=?,due_at=?,day_learning=?,learning_step=?,algorithm_version=?,revision=revision+1,updated_at=? WHERE node_id=?`;
export function updateReviewCard(
  db: WriteStatement<typeof updateReviewCardSql>,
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
      .query(updateReviewCardSql)
      .run(state, stage, dueAt, dayLearning, learningStep, algorithmVersion, updatedAt, nodeId).changes === 1
  );
}

export function readReadingState(
  db: SelectReader<'SELECT * FROM reading_state WHERE node_id=?', 'get'>,
  nodeId: string,
): ReadingStateRow | undefined {
  return db.query('SELECT * FROM reading_state WHERE node_id=?').get(nodeId) as ReadingStateRow | undefined;
}

const updateReadingStateSql = `UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,reading_position=COALESCE(?,reading_position),revision=revision+1 WHERE node_id=?`;
export function updateReadingState(
  db: WriteStatement<typeof updateReadingStateSql>,
  nodeId: string,
  dueAt: number,
  intervalMs: number,
  reps: number,
  lastReadAt: number | null,
  enabled: number,
  readingPosition: number | null,
): void {
  db.query(updateReadingStateSql).run(dueAt, intervalMs, reps, lastReadAt, enabled, readingPosition, nodeId);
}

const deleteDiscardedPendingSettingsSql = `DELETE FROM settings WHERE key GLOB 'syncPendingOp:*'
      AND (value->>'kind'<>'memory' OR value->>'afterState'->>'scope'='system_card_parent')
      AND NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=json_extract(value,'$.nodeId'))
      AND EXISTS(SELECT 1 FROM trash t WHERE t.node_id=json_extract(value,'$.nodeId') AND t.purged_at IS NOT NULL)
      AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=json_extract(value,'$.nodeId'))
      RETURNING substr(key,15) AS id,json_extract(value,'$.nodeId') AS node_id`;
export function deleteDiscardedPendingSettings(db: {
  readonly query: (sql: typeof deleteDiscardedPendingSettingsSql) => Pick<StatementSync, 'all'>;
}): Array<{ id: string; node_id: string }> {
  return db.query(deleteDiscardedPendingSettingsSql).all() as Array<{ id: string; node_id: string }>;
}

const pendingSql = `SELECT p.value FROM settings p LEFT JOIN nodes n ON n.id=p.value->>'nodeId'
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
export function readPendingSyncOps(db: SelectReader<typeof pendingSql, 'all'>): Array<{ value: string }> {
  return db.query(pendingSql).all() as Array<{ value: string }>;
}

const readReadingScheduleRowSql = `SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state
      WHERE node_id=?`;
export function readReadingScheduleRow(
  db: SelectReader<typeof readReadingScheduleRowSql, 'get'>,
  id: string,
): ReadingScheduleRow | undefined {
  return db.query(readReadingScheduleRowSql).get(id) as ReadingScheduleRow | undefined;
}

const readReviewScheduleRowSql =
  'SELECT enabled,due_at,stage,state,algorithm_version,day_learning FROM review_cards WHERE node_id=?';
export function readReviewScheduleRow(
  db: SelectReader<typeof readReviewScheduleRowSql, 'get'>,
  id: string,
): ReviewScheduleRow | undefined {
  return db.query(readReviewScheduleRowSql).get(id) as ReviewScheduleRow | undefined;
}

const hasNodeTagSql = 'SELECT 1 FROM node_tags WHERE node_id=? AND tag=?';
export function hasNodeTag(db: SelectReader<typeof hasNodeTagSql, 'get'>, id: string, name: string): boolean {
  return Boolean(db.query(hasNodeTagSql).get(id, name));
}

const readDayLearningSql = 'SELECT day_learning FROM review_cards WHERE node_id=? AND stage=? AND state=?';
export function readDayLearning(
  db: SelectReader<typeof readDayLearningSql, 'get'>,
  id: string,
  stage: number,
  state: string,
): { day_learning: number } | undefined {
  return db.query(readDayLearningSql).get(id, stage, state) as { day_learning: number } | undefined;
}

const writeReviewCardScheduleSql =
  'UPDATE review_cards SET enabled=?,due_at=?,stage=?,day_learning=?,learning_step=?,state=?,algorithm_version=?,updated_at=?,revision=revision+1 WHERE node_id=?';
export function writeReviewCardSchedule(
  db: WriteStatement<typeof writeReviewCardScheduleSql>,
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
  db.query(writeReviewCardScheduleSql).run(
    enabled,
    dueAt,
    stage,
    dayLearning,
    learningStep,
    state,
    algorithmVersion,
    updatedAt,
    id,
  );
}

const writeReadingScheduleSql =
  'UPDATE reading_state SET enabled=?,due_at=?,interval_ms=?,reps=?,last_read_at=?,revision=revision+1 WHERE node_id=?';
export function writeReadingSchedule(
  db: WriteStatement<typeof writeReadingScheduleSql>,
  id: string,
  enabled: number,
  dueAt: number,
  intervalMs: number,
  reps: number,
  lastReadAt: number | null,
): void {
  db.query(writeReadingScheduleSql).run(enabled, dueAt, intervalMs, reps, lastReadAt, id);
}

/** 按事件身份去重，只有新写入的操作需要继续登记。 */
const insertStudyOperationSql = `INSERT OR IGNORE INTO study_operations
      (event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,?,?,?,?)`;
export function insertStudyOperation(
  db: WriteStatement<typeof insertStudyOperationSql>,
  eventId: string,
  sessionId: string,
  nodeId: string,
  reviewedAt: number,
  beforeState: string,
  afterState: string,
): boolean {
  const inserted = db
    .query(insertStudyOperationSql)
    .run(eventId, sessionId, nodeId, 'schedule', reviewedAt, beforeState, afterState).changes;
  return inserted > 0;
}

const readStudyChangeRowsSql = `SELECT * FROM study_operations WHERE session_id=? AND event_id IN(SELECT value FROM json_each(?))`;
export function readStudyChangeRows(
  db: SelectReader<typeof readStudyChangeRowsSql, 'all'>,
  sessionId: string,
  ids: string[],
): StudyChangeRow[] {
  return db.query(readStudyChangeRowsSql).all(sessionId, JSON.stringify(ids)) as StudyChangeRow[];
}

export function markUndoTarget(
  db: WriteStatement<`UPDATE ${'review_log' | 'reading_log'} SET undone_at=? WHERE event_id=? AND node_id=?`>,
  table: 'review_log' | 'reading_log',
  targetId: string,
  nodeId: string,
  value: number | null,
): number {
  return Number(
    db.query(`UPDATE ${table} SET undone_at=? WHERE event_id=? AND node_id=?`).run(value, targetId, nodeId).changes,
  );
}

const markStudyOperationUndoneSql = 'UPDATE study_operations SET undone_at=? WHERE event_id=? AND node_id=?';
export function markStudyOperationUndone(
  db: WriteStatement<typeof markStudyOperationUndoneSql>,
  targetId: string,
  nodeId: string,
  value: number | null,
): void {
  db.query(markStudyOperationUndoneSql).run(value, targetId, nodeId);
}

const readUndoneAtSql = (table: 'review_log' | 'reading_log') =>
  `SELECT undone_at FROM ${table} WHERE event_id=? AND node_id=?` as const;
export function readUndoneAt(
  db: SelectReader<ReturnType<typeof readUndoneAtSql>, 'get'>,
  table: 'review_log' | 'reading_log',
  eventId: string,
  nodeId: string,
): { undone_at: number | null } | undefined {
  return db.query(readUndoneAtSql(table)).get(eventId, nodeId) as { undone_at: number | null } | undefined;
}
