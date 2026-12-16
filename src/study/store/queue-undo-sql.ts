/** 复习队列、先修依赖图、节点状态与撤销引擎存储 SQL。 */
import type { AgainChildCandidate } from '../../core/model';
import type { Repository } from '../../core/model';

import { queryMaterializedQueueCounts } from './due-totals-sql';
import type {
  DependencyMasteryRow,
  QueueCandidateRow,
  QueueCountByDeckRow,
  ReviewCandidateDetailRow,
  ScheduleTableRow,
  StudyOperationRow,
  UndoOperationSnapshot,
} from './sql-rows';

export function queryQueueCountsByDeck(
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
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
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
  cardScope: { filter: string; args: unknown[] },
  stages: readonly [1, 3] | readonly [2] | readonly [0],
  now: number,
): Iterable<QueueCandidateRow> {
  // 每个阶段单独按索引顺序读取。学习和重学合并时仍按到期时间、卡号交织，限额由上层统一扣减。
  const stream = `SELECT r.node_id AS id,r.review_deck_id,r.stage,r.day_learning,r.due_at,r.scheduled_days,r.difficulty,r.last_review_at
      FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND r.stage=? AND r.due_at<=? AND COALESCE(r.buried_until,0)<=?
        AND ${lock.clause} ${cardScope.filter}`;
  const sql = stages.map(() => stream).join(' UNION ALL ');
  return repository
    .query(`${lock.cte}${sql} ORDER BY due_at,id`)
    .iterate(
      ...(lock.args as Array<string | number | null>),
      ...stages.flatMap(stage => [stage, now, now, ...(cardScope.args as Array<string | number | null>)]),
    ) as Iterable<QueueCandidateRow>;
}

export function queryReviewCandidateDetails(repository: Repository, ids: string[]): ReviewCandidateDetailRow[] {
  return repository
    .query(`SELECT n.id,n.created_at,r.state,r.algorithm_version
          FROM nodes n JOIN review_cards r ON r.node_id=n.id
          WHERE n.id IN(SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids)) as ReviewCandidateDetailRow[];
}

export function queryUrgentLearningClozeId(
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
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
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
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
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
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

export function queryNodeStateRows(
  repository: Repository,
  id: string,
): {
  review: ScheduleTableRow | undefined;
  push: ScheduleTableRow | undefined;
  hold: boolean;
  lastReadAction: unknown;
} {
  const review = repository.query('SELECT * FROM review_cards WHERE node_id=?').get(id) as ScheduleTableRow | undefined;
  const push = repository.query('SELECT * FROM reading_state WHERE node_id=?').get(id) as ScheduleTableRow | undefined;
  const hold = Boolean(repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'").get(id));
  const lastRead = repository
    .query('SELECT action FROM reading_log WHERE node_id=? AND undone_at IS NULL ORDER BY reviewed_at DESC,rowid DESC LIMIT 1')
    .get(id) as { action?: unknown } | undefined;
  return { review, push, hold, lastReadAction: lastRead?.action };
}

export function setNodeTagFlag(repository: Repository, id: string, tag: string, on: boolean): void {
  if (on) repository.query('INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)').run(id, tag);
  else repository.query('DELETE FROM node_tags WHERE node_id=? AND tag=?').run(id, tag);
}

export function queryRequiredPrerequisites(repository: Repository, id: string, liveClozeSql: string): string[] {
  return repository
    .query(`
      SELECT o.prerequisite_id AS prerequisiteId
      FROM card_dependency_overrides o
      WHERE o.mode='require' AND o.dependent_id=? AND ${liveClozeSql}
    `)
    .all(id)
    .map(row => String(row.prerequisiteId));
}

export function queryPrerequisiteRows(
  repository: Repository,
  id: string,
  liveClozeSql: string,
): Array<{ prerequisiteId: string; dependentId: string; mode: string; title: string }> {
  return repository
    .query(`
      SELECT o.prerequisite_id AS prerequisiteId,o.dependent_id AS dependentId,o.mode,prerequisite.title
      FROM card_dependency_overrides o
      JOIN nodes prerequisite ON prerequisite.id=o.prerequisite_id
      WHERE o.mode='require' AND o.dependent_id=? AND ${liveClozeSql}
      ORDER BY prerequisite.title COLLATE NOCASE,o.prerequisite_id
    `)
    .all(id) as Array<{ prerequisiteId: string; dependentId: string; mode: string; title: string }>;
}

export function countActiveEndpoints(
  repository: Repository,
  dependentId: string,
  prerequisiteId: string,
  kindFilter: string,
): number {
  return Number(
    repository
      .query(`SELECT count(*) AS n FROM nodes WHERE id IN (?,?) AND ${kindFilter} AND deleted_at IS NULL`)
      .get(dependentId, prerequisiteId)?.n || 0,
  );
}

export function getDependencyOverrideMode(
  repository: Repository,
  prerequisiteId: string,
  dependentId: string,
): unknown {
  return repository
    .query('SELECT mode FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
    .get(prerequisiteId, dependentId)?.mode;
}

export function deleteDependencyOverride(repository: Repository, prerequisiteId: string, dependentId: string): number {
  return Number(
    repository
      .query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
      .run(prerequisiteId, dependentId).changes,
  );
}

export function upsertDependencyOverride(
  repository: Repository,
  prerequisiteId: string,
  dependentId: string,
  mode: string,
): void {
  repository
    .query(`
      INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,?,'manual')
      ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin='manual'
    `)
    .run(prerequisiteId, dependentId, mode);
}

export function hasDependencyCycle(repository: Repository, prerequisiteId: string, dependentId: string): boolean {
  return Boolean(
    repository
      .query(`
      WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
        SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
      ), descendants(id) AS (
        SELECT dependentId FROM edges WHERE prerequisiteId=? AND dependentId=?
        UNION
        SELECT e.dependentId FROM edges e JOIN descendants d ON d.id=e.prerequisiteId
      )
      SELECT 1 FROM descendants WHERE id=? LIMIT 1
    `)
      .get(prerequisiteId, dependentId, prerequisiteId),
  );
}

export function queryAllRequiredDependencyEdges(
  repository: Repository,
  liveClozeSql: string,
): Array<{ prerequisiteId: string; dependentId: string }> {
  return repository
    .query(`
      SELECT o.prerequisite_id AS prerequisiteId,o.dependent_id AS dependentId
      FROM card_dependency_overrides o
      WHERE o.mode='require' AND ${liveClozeSql}
    `)
    .all() as Array<{ prerequisiteId: string; dependentId: string }>;
}

export function queryDependencyMasteryRows(repository: Repository, uniqueIds: string[]): DependencyMasteryRow[] {
  return repository
    .query(`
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
    `)
    .all(JSON.stringify(uniqueIds)) as DependencyMasteryRow[];
}

export function queryEffectiveRatingsBatch(
  repository: Repository,
  activeIds: string[],
): Array<{ id: string; rating: number }> {
  return repository
    .query(`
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
    `)
    .all(JSON.stringify(activeIds)) as Array<{ id: string; rating: number }>;
}

export function readingEventSource(repository: Repository, eventId: string): 'tree' | 'push' {
  const row = repository
    .query("SELECT json_extract(after_state,'$.source') AS source FROM reading_log WHERE event_id=?")
    .get(eventId);
  return row?.source === 'tree' ? 'tree' : 'push';
}

export function getUndoableStudyOperation(
  repository: Repository,
  requestedId: string,
  againChildBatch: string,
): StudyOperationRow | undefined {
  const find = repository.query(
    "SELECT * FROM study_operations WHERE event_id=? AND undone_at IS NULL AND kind IN ('fsrs','reading')",
  );
  let event = find.get(requestedId) as StudyOperationRow | undefined;
  if (event && String(event.session_id).startsWith(againChildBatch))
    event = find.get(String(event.session_id).slice(againChildBatch.length)) as StudyOperationRow | undefined;
  return event;
}

export function queryChildStudyOperations(repository: Repository, sessionId: string): StudyOperationRow[] {
  return repository.query('SELECT * FROM study_operations WHERE session_id=?').all(sessionId) as StudyOperationRow[];
}

export function getScheduleTableRow(
  repository: Repository,
  table: 'review_cards' | 'reading_state',
  nodeId: string,
): ScheduleTableRow | undefined {
  return repository.query(`SELECT * FROM ${table} WHERE node_id=?`).get(nodeId) as ScheduleTableRow | undefined;
}

export function restoreOperationRows(
  repository: Repository,
  input: {
    fsrs: boolean;
    nodeId: string;
    eventId: string;
    now: number;
    clearLeech: boolean;
    restorePush?: {
      enabled: number;
      due_at: number;
      interval_ms: number;
      reps: number;
      last_read_at: number | null;
    };
    before: UndoOperationSnapshot;
  },
): number {
  const { fsrs, nodeId, eventId, now, clearLeech, restorePush, before } = input;
  if (clearLeech) repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='leech'").run(nodeId);
  if (restorePush) {
    // 仅实际写入暂停来源的评分有此快照。旧记录和仅标注不改动待办参数。
    if (before._pauseOrigin) {
      const key = 'todoOrigin:' + nodeId;
      if (before._pauseOrigin.before === null) repository.query('DELETE FROM settings WHERE key=?').run(key);
      else repository.setSetting(key, before._pauseOrigin.before);
    }
    repository
      .query(
        'UPDATE reading_state SET enabled=?,due_at=?,interval_ms=?,reps=?,last_read_at=?,revision=revision+1 WHERE node_id=?',
      )
      .run(
        restorePush.enabled,
        restorePush.due_at,
        restorePush.interval_ms,
        restorePush.reps,
        restorePush.last_read_at,
        nodeId,
      );
  }
  if (fsrs) {
    repository
      .query(
        'UPDATE review_cards SET state=?,due_at=?,stage=?,enabled=?,day_learning=?,learning_step=?,algorithm_version=?,revision=revision+1,updated_at=? WHERE node_id=?',
      )
      .run(
        before.state as string,
        Number(before.due_at),
        Number(before.stage),
        Number(before.enabled),
        Number(before.day_learning ?? 0),
        Number(before.learning_step ?? 0),
        before.algorithm_version as string,
        now,
        nodeId,
      );
  } else {
    if (before._pendingGrade) repository.setSetting('readingPendingGrade:' + nodeId, before._pendingGrade);
    repository
      .query(
        'UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,revision=revision+1 WHERE node_id=?',
      )
      .run(
        Number(before.due_at),
        Number(before.interval_ms),
        Number(before.reps),
        before.last_read_at as number | null,
        Number(before.enabled),
        nodeId,
      );
  }
  repository.query('UPDATE study_operations SET undone_at=? WHERE event_id=?').run(now, eventId);
  return Number(
    repository.query(`UPDATE ${fsrs ? 'review_log' : 'reading_log'} SET undone_at=? WHERE event_id=?`).run(now, eventId)
      .changes,
  );
}

export function listRequiredPrerequisitePairs(repository: Repository): Array<{ child: string; parent: string }> {
  const rows = repository
    .query("SELECT prerequisite_id AS child,dependent_id AS parent FROM card_dependency_overrides WHERE mode='require'")
    .all() as Array<{ child?: unknown; parent?: unknown }>;
  return rows.map(row => ({ child: String(row.child ?? ''), parent: String(row.parent ?? '') }));
}

export function getReviewBurialForUndo(repository: Repository, id: string) {
  return repository.query('SELECT due_at,buried_until,revision FROM review_cards WHERE node_id=?').get(id) as
    | Pick<ScheduleTableRow, 'due_at' | 'buried_until' | 'revision'>
    | undefined;
}

export function unburyReviewCardKeepDueOnUndo(repository: Repository, id: string, now: number): void {
  repository
    .query('UPDATE review_cards SET buried_until=0,revision=revision+1,updated_at=? WHERE node_id=?')
    .run(now, id);
  repository
    .query('UPDATE reading_state SET buried_until=0,revision=revision+1 WHERE node_id=?')
    .run(id);
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
}

export function unburyReviewCardOnUndo(repository: Repository, id: string, dueAt: number, now: number): void {
  repository
    .query('UPDATE review_cards SET due_at=?,buried_until=0,revision=revision+1,updated_at=? WHERE node_id=?')
    .run(dueAt, now, id);
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
}

export function pauseReviewAndEnableReading(repository: Repository, id: string): void {
  repository.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
  repository.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(id);
}

export function queryAgainCandidates(repository: Repository, prereqIds: string[]): AgainChildCandidate[] {
  return repository
    .query(`
    SELECT n.id,n.title,r.revision,r.due_at AS dueAt FROM nodes n JOIN review_cards r ON r.node_id=n.id
    WHERE n.id IN(SELECT value FROM json_each(?)) AND n.kind='cloze' AND n.deleted_at IS NULL AND r.enabled=1
      AND r.last_review_at IS NOT NULL
    ORDER BY n.position,n.id
  `)
    .all(JSON.stringify(prereqIds)) as Array<{ id: string; title: string; revision: number; dueAt: number }>;
}
