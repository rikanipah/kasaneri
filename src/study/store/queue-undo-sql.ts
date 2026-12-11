/** 复习队列、先修依赖图、节点状态与撤销引擎存储 SQL。 */
import type { AgainChildCandidate } from '../../core/model';
import type { Repository } from '../../data/database';

type SqlRow = { [key: string]: unknown };

export function queryQueueCountsByDeck(
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
  scope: { filter: string; args: unknown[] },
  now: number,
  horizon: number,
): SqlRow[] {
  return repository
    .query(`${lock.cte}SELECT r.review_deck_id AS id,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning
    FROM review_cards r
    WHERE r.enabled=1 AND r.eligible=1 AND r.due_at<=?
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
    ) as SqlRow[];
}

export function hasAbsolutePriorityNodes(repository: Repository): boolean {
  return Boolean(repository.query('SELECT 1 FROM nodes WHERE priority=0 AND deleted_at IS NULL LIMIT 1').get());
}

export function iterateReadingQueueWithAbsPriority(
  repository: Repository,
  readingDue: string,
  scope: { filter: string; args: unknown[] },
  now: number,
): Iterable<SqlRow> {
  return repository
    .query(`WITH RECURSIVE absolute_priority(id) AS (
        SELECT id FROM nodes WHERE priority=0 AND deleted_at IS NULL
        UNION ALL
        SELECT child.id FROM nodes child JOIN absolute_priority parent ON parent.id=child.parent_id
        WHERE child.priority IS NULL AND child.deleted_at IS NULL
      )
        SELECT n.id,n.parent_id,n.folder_id,n.priority,s.due_at,s.interval_ms FROM reading_state s JOIN nodes n ON n.id=s.node_id
        LEFT JOIN review_cards r ON r.node_id=n.id
        WHERE ${readingDue} ${scope.filter}
        ORDER BY n.id IN(SELECT id FROM absolute_priority) DESC,s.due_at,n.position,n.id`)
    .iterate(now, now, ...(scope.args as Array<string | number | null>)) as Iterable<SqlRow>;
}

export function iterateReadingQueueSimple(
  repository: Repository,
  scope: { filter: string; args: unknown[] },
  now: number,
): Iterable<SqlRow> {
  return repository
    .query(`SELECT s.node_id AS id,s.folder_id,s.due_at,s.interval_ms
        FROM reading_state s
        WHERE s.enabled=1 AND s.eligible=1 AND s.due_at<=? AND COALESCE(s.buried_until,0)<=? ${scope.filter}
        ORDER BY s.due_at,s.node_id`)
    .iterate(now, now, ...(scope.args as Array<string | number | null>)) as Iterable<SqlRow>;
}

export function queryNodeParentPriorityPositions(repository: Repository, ids: string[]): SqlRow[] {
  return repository
    .query('SELECT id,parent_id,priority,position FROM nodes WHERE id IN(SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids)) as SqlRow[];
}

export function iterateReviewStageCandidates(
  repository: Repository,
  lock: { cte: string; clause: string; args: unknown[] },
  cardScope: { filter: string; args: unknown[] },
  stagePred: string,
  now: number,
): Iterable<SqlRow> {
  return repository
    .query(`${lock.cte}SELECT r.node_id AS id,r.review_deck_id,r.stage,r.day_learning,r.due_at,r.scheduled_days,r.difficulty,r.last_review_at
      FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND ${stagePred} AND r.due_at<=? AND COALESCE(r.buried_until,0)<=?
        AND ${lock.clause} ${cardScope.filter}
      ORDER BY r.due_at,r.node_id`)
    .iterate(
      ...(lock.args as Array<string | number | null>),
      now,
      now,
      ...(cardScope.args as Array<string | number | null>),
    ) as Iterable<SqlRow>;
}

export function queryReviewCandidateDetails(repository: Repository, ids: string[]): SqlRow[] {
  return repository
    .query(`SELECT n.id,n.created_at,r.state,r.algorithm_version
          FROM nodes n JOIN review_cards r ON r.node_id=n.id
          WHERE n.id IN(SELECT value FROM json_each(?))`)
    .all(JSON.stringify(ids)) as SqlRow[];
}

export function queryNodeAncestors(repository: Repository, ids: string[]): SqlRow[] {
  return repository
    .query(`WITH RECURSIVE anc(id,parent_id,priority) AS (
      SELECT id,parent_id,priority FROM nodes WHERE id IN(SELECT value FROM json_each(?)) AND deleted_at IS NULL
      UNION
      SELECT p.id,p.parent_id,p.priority FROM nodes p JOIN anc c ON p.id=c.parent_id WHERE p.deleted_at IS NULL
    ) SELECT id,parent_id,priority FROM anc`)
    .all(JSON.stringify(ids)) as SqlRow[];
}

export function getNodeParentPriority(repository: Repository, id: string): SqlRow | undefined {
  return repository.query('SELECT id,parent_id,priority FROM nodes WHERE id=? AND deleted_at IS NULL').get(id) as
    | SqlRow
    | undefined;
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
  review: SqlRow | undefined;
  push: SqlRow | undefined;
  hold: boolean;
  lastReadAction: unknown;
} {
  const review = repository.query('SELECT * FROM review_cards WHERE node_id=?').get(id) as SqlRow | undefined;
  const push = repository.query('SELECT * FROM reading_state WHERE node_id=?').get(id) as SqlRow | undefined;
  const hold = Boolean(repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'").get(id));
  const lastRead = repository
    .query('SELECT action FROM reading_log WHERE node_id=? AND undone_at IS NULL ORDER BY reviewed_at DESC LIMIT 1')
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

export function queryDependencyMasteryRows(repository: Repository, uniqueIds: string[]): SqlRow[] {
  return repository
    .query(`
      SELECT n.id AS id,n.kind AS kind,n.folder_id AS folderId,rc.review_deck_id AS reviewDeckId,
        rs.enabled AS readingEnabled,rs.interval_ms AS readingInterval,rs.reps AS readingReps,
        rc.enabled AS reviewEnabled,rc.state IS NOT NULL AS hasState,
        json_extract(rc.state,'$.finalIntervalDays') AS finalIntervalDays,
        json_extract(rc.state,'$.dueAt') AS stateDueAt,
        rc.scheduled_days AS scheduledDays,
        rc.last_review_at AS lastReviewAt,rc.due_at AS dueAt,rc.stage AS stage
      FROM nodes n
      LEFT JOIN reading_state rs ON rs.node_id=n.id
      LEFT JOIN review_cards rc ON rc.node_id=n.id
      WHERE n.deleted_at IS NULL AND n.id IN(SELECT value FROM json_each(?))
    `)
    .all(JSON.stringify(uniqueIds)) as SqlRow[];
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

export function getUndoableStudyOperation(
  repository: Repository,
  requestedId: string,
  againChildBatch: string,
): SqlRow | undefined {
  const find = repository.query(
    "SELECT * FROM study_operations WHERE event_id=? AND undone_at IS NULL AND kind IN ('fsrs','reading')",
  );
  let event = find.get(requestedId) as SqlRow | undefined;
  if (event && String(event.session_id).startsWith(againChildBatch))
    event = find.get(String(event.session_id).slice(againChildBatch.length)) as SqlRow | undefined;
  return event;
}

export function queryChildStudyOperations(repository: Repository, sessionId: string): SqlRow[] {
  return repository.query('SELECT * FROM study_operations WHERE session_id=?').all(sessionId) as SqlRow[];
}

export function getScheduleTableRow(
  repository: Repository,
  table: 'review_cards' | 'reading_state',
  nodeId: string,
): SqlRow | undefined {
  return repository.query(`SELECT * FROM ${table} WHERE node_id=?`).get(nodeId) as SqlRow | undefined;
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
    before: SqlRow;
  },
): number {
  const { fsrs, nodeId, eventId, now, clearLeech, restorePush, before } = input;
  if (clearLeech) repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='leech'").run(nodeId);
  if (restorePush) {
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

export function getReviewDueAt(repository: Repository, id: string): number | undefined {
  const row = repository.query('SELECT due_at FROM review_cards WHERE node_id=?').get(id) as
    | { due_at?: unknown }
    | undefined;
  return row ? Number(row.due_at) : undefined;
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
    WHERE n.id IN(SELECT value FROM json_each(?)) AND n.study_ready=1 AND r.enabled=1
      AND r.last_review_at IS NOT NULL
    ORDER BY n.position,n.id
  `)
    .all(JSON.stringify(prereqIds)) as unknown as AgainChildCandidate[];
}
