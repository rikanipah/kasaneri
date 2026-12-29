/** 复习队列、先修依赖图、节点状态与撤销所需的查询。 */
import type { StudyLock } from './deck-scope';
import type { AgainChildCandidate } from '../../core/model';
import type { Repository } from '../../core/model';
import type { QuotaReader } from './quota-sql';

import { queryMaterializedQueueCounts } from './due-totals-sql';
import type {
  DependencyMasteryRow,
  QueueCandidateRow,
  QueueCountByDeckRow,
  ReviewCandidateDetailRow,
  ScheduleTableRow,
  StudyOperationRow,
} from './sql-rows';

type Statement<Sql extends string, Method extends 'get' | 'all' | 'run'> = {
  readonly query: (sql: Sql) => Pick<ReturnType<Repository['query']>, Method>;
};

type QueueDetailQuery =
  | `SELECT n.id,n.created_at,r.state,r.algorithm_version${string}`
  | "SELECT prerequisite_id AS child,dependent_id AS parent FROM card_dependency_overrides WHERE mode='require'"
  | `${StudyLock['cte']}SELECT r.node_id AS id,${string}WHERE r.node_id IN(SELECT value FROM json_each(?))${string}`;

// 阶段候选必须流式读取，详情只在上层截取候选之后批量查询。
export type QueueReader = QuotaReader & {
  readonly query: ((sql: QueueDetailQuery) => Pick<ReturnType<Repository['query']>, 'all'>) &
    ((
      sql: `${StudyLock['cte']}SELECT r.node_id AS id,${string} ORDER BY due_at,id`,
    ) => Pick<ReturnType<Repository['query']>, 'iterate'>);
};

export function queryQueueCountsByDeck(
  repository: QuotaReader,
  lock: StudyLock,
  scope: { filter: string; args: unknown[] },
  now: number,
  horizon: number,
): QueueCountByDeckRow[] {
  const fast = queryMaterializedQueueCounts(repository, lock, scope, now, horizon);
  if (fast) return fast;
  return repository
    .query(`${lock.cte}SELECT r.review_deck_id AS id,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning
    FROM review_cards r
    WHERE likely(r.enabled=1) AND r.eligible=1 AND r.due_at<=?
      AND COALESCE(r.buried_until,0)<=? AND ${lock.clause} ${scope.filter}
    GROUP BY r.review_deck_id`)
    .all(
      ...(lock.args as Array<string | number | null>),
      now,
      now,
      horizon,
      now,
      horizon,
      now,
      ...(scope.args as Array<string | number | null>),
    ) as QueueCountByDeckRow[];
}

export function iterateReviewStageCandidates(
  repository: QueueReader,
  lock: StudyLock,
  cardScope: { filter: string; args: unknown[] },
  stages: readonly [1, 3] | readonly [2] | readonly [0],
  now: number,
): Iterable<QueueCandidateRow> {
  // 每个阶段单独按索引顺序读取。学习和重学合并时仍按到期时间、卡号交织，限额由上层统一扣减。
  const stream =
    `SELECT r.node_id AS id,r.review_deck_id,r.stage,r.day_learning,r.due_at,r.scheduled_days,r.difficulty,r.last_review_at
      FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND r.stage=? AND r.due_at<=? AND COALESCE(r.buried_until,0)<=?
        AND ${lock.clause} ${cardScope.filter}` as const;
  const sql = stages.length === 1 ? stream : (`${stream} UNION ALL ${stream}` as const);
  return repository
    .query(`${lock.cte}${sql} ORDER BY due_at,id`)
    .iterate(
      ...(lock.args as Array<string | number | null>),
      ...stages.flatMap(stage => [stage, now, now, ...(cardScope.args as Array<string | number | null>)]),
    ) as Iterable<QueueCandidateRow>;
}

export function queryReviewCandidatesByIds(
  repository: QueueReader,
  lock: StudyLock,
  cardScope: { filter: string; args: unknown[] },
  ids: string[],
  now: number,
): QueueCandidateRow[] {
  if (!ids.length) return [];
  return repository
    .query(
      `${lock.cte}SELECT r.node_id AS id,r.review_deck_id,r.stage,r.day_learning,r.due_at,r.scheduled_days,r.difficulty,r.last_review_at
      FROM review_cards r
      WHERE r.node_id IN(SELECT value FROM json_each(?)) AND r.enabled=1 AND r.eligible=1
        AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause} ${cardScope.filter}
      ORDER BY r.due_at,r.node_id`,
    )
    .all(
      ...(lock.args as Array<string | number | null>),
      JSON.stringify(ids),
      now,
      now,
      ...(cardScope.args as Array<string | number | null>),
    ) as QueueCandidateRow[];
}

export function queryReviewCandidateDetails(repository: QueueReader, ids: string[]): ReviewCandidateDetailRow[] {
  return repository
    .query(`SELECT n.id,n.created_at,r.state,r.algorithm_version
          FROM nodes n JOIN review_cards r ON r.node_id=n.id
          WHERE n.id IN(SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids)) as ReviewCandidateDetailRow[];
}

export function queryUrgentLearningClozeId(
  repository: Statement<
    `${StudyLock['cte']}SELECT r.node_id,r.day_learning FROM review_cards r${string}ORDER BY (r.reps=0), r.due_at, r.learning_step, r.node_id LIMIT 1`,
    'get'
  >,
  lock: StudyLock,
  cardScope: { filter: string; args: unknown[] },
  now: number,
): string | null {
  const urgent = repository
    .query(`${lock.cte}SELECT r.node_id,r.day_learning FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND r.stage IN(1,3)
        AND COALESCE(r.day_learning,0)=0 AND COALESCE(r.buried_until,0)<=? AND r.due_at<=? AND ${lock.clause} ${cardScope.filter}
        ORDER BY (r.reps=0), r.due_at, r.learning_step, r.node_id LIMIT 1`)
    .get(
      ...(lock.args as Array<string | number | null>),
      now,
      now,
      ...(cardScope.args as Array<string | number | null>),
    ) as { node_id?: string } | undefined;
  return urgent?.node_id ? String(urgent.node_id) : null;
}

export function queryLearnAheadClozeIds(
  repository: Statement<
    `${StudyLock['cte']}SELECT r.node_id FROM review_cards r${string}ORDER BY (r.reps=0), r.due_at, r.learning_step, r.node_id LIMIT 2`,
    'all'
  >,
  lock: StudyLock,
  cardScope: { filter: string; args: unknown[] },
  now: number,
  learnAheadMs: number,
): string[] {
  return (
    repository
      .query(`${lock.cte}SELECT r.node_id FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND r.stage IN(1,3)
        AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause} ${cardScope.filter}
        ORDER BY (r.reps=0), r.due_at, r.learning_step, r.node_id LIMIT 2`)
      .all(
        ...(lock.args as Array<string | number | null>),
        now + learnAheadMs,
        now,
        ...(cardScope.args as Array<string | number | null>),
      ) as Array<{ node_id: unknown }>
  ).map(row => String(row.node_id));
}

export function queryNextReviewDueAt(
  repository: Statement<
    `${StudyLock['cte']}SELECT r.due_at FROM review_cards r${string}ORDER BY r.due_at ASC LIMIT 1`,
    'get'
  >,
  lock: StudyLock,
  cardScope: { filter: string; args: unknown[] },
): number | null {
  const next = repository
    .query(`${lock.cte}SELECT r.due_at FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND ${lock.clause} ${cardScope.filter}
      ORDER BY r.due_at ASC LIMIT 1`)
    .get(...(lock.args as Array<string | number | null>), ...(cardScope.args as Array<string | number | null>)) as
    | { due_at?: number }
    | undefined;
  return next?.due_at ? Number(next.due_at) : null;
}

const reviewStateSql = 'SELECT * FROM review_cards WHERE node_id=?';
const readingStateSql = 'SELECT * FROM reading_state WHERE node_id=?';
const heldSql = "SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'";
const lastReadSql =
  'SELECT action FROM reading_log WHERE node_id=? AND undone_at IS NULL ORDER BY reviewed_at DESC,rowid DESC LIMIT 1';
export function queryNodeStateRows(
  repository: Statement<typeof reviewStateSql | typeof readingStateSql | typeof heldSql | typeof lastReadSql, 'get'>,
  id: string,
): {
  review: ScheduleTableRow | undefined;
  push: ScheduleTableRow | undefined;
  hold: boolean;
  lastReadAction: unknown;
} {
  const review = repository.query(reviewStateSql).get(id) as ScheduleTableRow | undefined;
  const push = repository.query(readingStateSql).get(id) as ScheduleTableRow | undefined;
  const hold = Boolean(repository.query(heldSql).get(id));
  const lastRead = repository.query(lastReadSql).get(id) as { action?: unknown } | undefined;
  return { review, push, hold, lastReadAction: lastRead?.action };
}

const addTagSql = 'INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)';
const removeTagSql = 'DELETE FROM node_tags WHERE node_id=? AND tag=?';
export function setNodeTagFlag(
  repository: Statement<typeof addTagSql | typeof removeTagSql, 'run'>,
  id: string,
  tag: string,
  on: boolean,
): void {
  if (on) repository.query(addTagSql).run(id, tag);
  else repository.query(removeTagSql).run(id, tag);
}

const liveClozeCard = (alias: 'p' | 'd') =>
  `EXISTS(SELECT 1 FROM nodes ${alias} WHERE ${alias}.id=o.${alias === 'p' ? 'prerequisite_id' : 'dependent_id'}
  AND ${alias}.kind='cloze' AND ${alias}.deleted_at IS NULL)` as const;

const liveClozeSql = `${liveClozeCard('p')} AND ${liveClozeCard('d')}` as const;

const requiredSql = `
      SELECT o.prerequisite_id AS prerequisiteId
      FROM card_dependency_overrides o
      WHERE o.mode='require' AND o.dependent_id=? AND ${liveClozeSql}
    ` as const;
export function queryRequiredPrerequisites(repository: Statement<typeof requiredSql, 'all'>, id: string): string[] {
  return repository
    .query(requiredSql)
    .all(id)
    .map(row => String(row.prerequisiteId));
}

const prerequisiteRowsSql = `
      SELECT o.prerequisite_id AS prerequisiteId,o.dependent_id AS dependentId,o.mode,prerequisite.title
      FROM card_dependency_overrides o
      JOIN nodes prerequisite ON prerequisite.id=o.prerequisite_id
      WHERE o.mode='require' AND o.dependent_id=? AND ${liveClozeSql}
      ORDER BY prerequisite.title COLLATE NOCASE,o.prerequisite_id
    ` as const;
export function queryPrerequisiteRows(
  repository: Statement<typeof prerequisiteRowsSql, 'all'>,
  id: string,
): Array<{ prerequisiteId: string; dependentId: string; mode: string; title: string }> {
  return repository.query(prerequisiteRowsSql).all(id) as Array<{
    prerequisiteId: string;
    dependentId: string;
    mode: string;
    title: string;
  }>;
}

export function countActiveEndpoints(
  repository: Statement<
    `SELECT count(*) AS n FROM nodes WHERE id IN (?,?) AND ${"kind='cloze'" | "kind<>'folder'"} AND deleted_at IS NULL`,
    'get'
  >,
  dependentId: string,
  prerequisiteId: string,
  kindFilter: "kind='cloze'" | "kind<>'folder'",
): number {
  return Number(
    repository
      .query(`SELECT count(*) AS n FROM nodes WHERE id IN (?,?) AND ${kindFilter} AND deleted_at IS NULL`)
      .get(dependentId, prerequisiteId)?.n || 0,
  );
}

const overrideModeSql = 'SELECT mode FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?';
export function getDependencyOverrideMode(
  repository: Statement<typeof overrideModeSql, 'get'>,
  prerequisiteId: string,
  dependentId: string,
): unknown {
  return repository.query(overrideModeSql).get(prerequisiteId, dependentId)?.mode;
}

const removeOverrideSql = 'DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?';
export function deleteDependencyOverride(
  repository: Statement<typeof removeOverrideSql, 'run'>,
  prerequisiteId: string,
  dependentId: string,
): number {
  return Number(repository.query(removeOverrideSql).run(prerequisiteId, dependentId).changes);
}

const saveOverrideSql = `
      INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,?,'manual')
      ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin='manual'
    `;
export function upsertDependencyOverride(
  repository: Statement<typeof saveOverrideSql, 'run'>,
  prerequisiteId: string,
  dependentId: string,
  mode: string,
): void {
  repository.query(saveOverrideSql).run(prerequisiteId, dependentId, mode);
}

const cycleSql = `
      WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
        SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
      ), descendants(id) AS (
        SELECT dependentId FROM edges WHERE prerequisiteId=? AND dependentId=?
        UNION
        SELECT e.dependentId FROM edges e JOIN descendants d ON d.id=e.prerequisiteId
      )
      SELECT 1 FROM descendants WHERE id=? LIMIT 1
    `;
export function hasDependencyCycle(
  repository: Statement<typeof cycleSql, 'get'>,
  prerequisiteId: string,
  dependentId: string,
): boolean {
  return Boolean(repository.query(cycleSql).get(prerequisiteId, dependentId, prerequisiteId));
}

const allRequiredSql = `
      SELECT o.prerequisite_id AS prerequisiteId,o.dependent_id AS dependentId
      FROM card_dependency_overrides o
      WHERE o.mode='require' AND ${liveClozeSql}
    ` as const;
export function queryAllRequiredDependencyEdges(
  repository: Statement<typeof allRequiredSql, 'all'>,
): Array<{ prerequisiteId: string; dependentId: string }> {
  return repository.query(allRequiredSql).all() as Array<{ prerequisiteId: string; dependentId: string }>;
}

const masterySql = `
      SELECT n.id AS id,n.kind AS kind,n.folder_id AS folderId,rc.review_deck_id AS reviewDeckId,
        rs.enabled AS readingEnabled,rs.interval_ms AS readingInterval,rs.reps AS readingReps,
        rc.enabled AS reviewEnabled,rc.state IS NOT NULL AS hasState,
        json_extract(rc.state,'$.finalIntervalDays') AS finalIntervalDays,
        json_extract(rc.state,'$.dueAt') AS stateDueAt,
        rc.scheduled_days AS scheduledDays,
        rc.last_review_at AS lastReviewAt,rc.due_at AS dueAt,rc.stage AS stage,
        rc.buried_until AS buriedUntil,
        EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS holdTag
      FROM nodes n
      LEFT JOIN reading_state rs ON rs.node_id=n.id
      LEFT JOIN review_cards rc ON rc.node_id=n.id
      WHERE n.deleted_at IS NULL AND n.id IN(SELECT value FROM json_each(?))
    `;
export function queryDependencyMasteryRows(
  repository: Statement<typeof masterySql, 'all'>,
  uniqueIds: string[],
): DependencyMasteryRow[] {
  return repository.query(masterySql).all(JSON.stringify(uniqueIds)) as DependencyMasteryRow[];
}

const ratingsSql = `
      WITH ranked AS (
        SELECT rl.node_id AS id,rl.rating,
          ROW_NUMBER() OVER (
            PARTITION BY rl.node_id
            ORDER BY CASE WHEN rl.after_state=rc.state THEN 0 ELSE 1 END,rl.reviewed_at DESC,rl.event_id DESC
          ) AS rn
        FROM review_log rl
        JOIN review_cards rc ON rc.node_id=rl.node_id
        WHERE rl.node_id IN(SELECT value FROM json_each(?))
          AND rl.undone_at IS NULL
          AND (
            rl.after_state=rc.state
            OR (
              rl.algorithm_version='anki:historical'
              AND rc.last_review_at IS NOT NULL
              AND rl.reviewed_at>=(rc.last_review_at/1000)*1000
              AND rl.reviewed_at<(rc.last_review_at/1000)*1000+1000
              AND json_extract(rl.details,'$.anki.type') IS NOT 4
            )
          )
      )
      SELECT id,rating FROM ranked WHERE rn=1
    `;
export function queryEffectiveRatingsBatch(
  repository: Statement<typeof ratingsSql, 'all'>,
  activeIds: string[],
): Array<{ id: string; rating: number }> {
  return repository.query(ratingsSql).all(JSON.stringify(activeIds)) as Array<{ id: string; rating: number }>;
}

const eventSourceSql = "SELECT json_extract(after_state,'$.source') AS source FROM reading_log WHERE event_id=?";
export function readingEventSource(
  repository: Statement<typeof eventSourceSql, 'get'>,
  eventId: string,
): 'tree' | 'push' {
  const row = repository.query(eventSourceSql).get(eventId);
  return row?.source === 'tree' ? 'tree' : 'push';
}

const undoableSql =
  "SELECT * FROM study_operations WHERE event_id=? AND undone_at IS NULL AND kind IN ('fsrs','reading')";
export function getUndoableStudyOperation(
  repository: Statement<typeof undoableSql, 'get'>,
  requestedId: string,
  againChildBatch: string,
): StudyOperationRow | undefined {
  const find = repository.query(undoableSql);
  let event = find.get(requestedId) as StudyOperationRow | undefined;
  if (event && String(event.session_id).startsWith(againChildBatch))
    event = find.get(String(event.session_id).slice(againChildBatch.length)) as StudyOperationRow | undefined;
  return event;
}

const childOperationsSql = 'SELECT * FROM study_operations WHERE session_id=?';
export function queryChildStudyOperations(
  repository: Statement<typeof childOperationsSql, 'all'>,
  sessionId: string,
): StudyOperationRow[] {
  return repository.query(childOperationsSql).all(sessionId) as StudyOperationRow[];
}

export function getScheduleTableRow(
  repository: Statement<typeof reviewStateSql | typeof readingStateSql, 'get'>,
  table: 'review_cards' | 'reading_state',
  nodeId: string,
): ScheduleTableRow | undefined {
  return repository.query(`SELECT * FROM ${table} WHERE node_id=?`).get(nodeId) as ScheduleTableRow | undefined;
}

export function listRequiredPrerequisitePairs(repository: QueueReader): Array<{ child: string; parent: string }> {
  const rows = repository
    .query("SELECT prerequisite_id AS child,dependent_id AS parent FROM card_dependency_overrides WHERE mode='require'")
    .all() as Array<{ child?: unknown; parent?: unknown }>;
  return rows.map(row => ({ child: String(row.child ?? ''), parent: String(row.parent ?? '') }));
}

const reviewBurialSql = 'SELECT due_at,buried_until,revision FROM review_cards WHERE node_id=?';
export function getReviewBurialForUndo(repository: Statement<typeof reviewBurialSql, 'get'>, id: string) {
  return repository.query(reviewBurialSql).get(id) as
    | Pick<ScheduleTableRow, 'due_at' | 'buried_until' | 'revision'>
    | undefined;
}

const againCandidatesSql = `
    SELECT n.id,n.title,r.revision,r.due_at AS dueAt FROM nodes n JOIN review_cards r ON r.node_id=n.id
    WHERE n.id IN(SELECT value FROM json_each(?)) AND n.kind='cloze' AND n.deleted_at IS NULL AND r.enabled=1
      AND r.last_review_at IS NOT NULL
    ORDER BY n.position,n.id
  `;
export function queryAgainCandidates(
  repository: Statement<typeof againCandidatesSql, 'all'>,
  prereqIds: string[],
): AgainChildCandidate[] {
  return repository.query(againCandidatesSql).all(JSON.stringify(prereqIds)) as Array<{
    id: string;
    title: string;
    revision: number;
    dueAt: number;
  }>;
}
