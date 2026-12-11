/** 学习生命周期存储：承接卡片登记、启停、搁置、留存、重排与类型转换 SQL。 */
import type { Repository } from '../../data/database';

type SqlRow = { [key: string]: unknown };

export function getActiveNodeKind(repository: Repository, id: string): string | null {
  const row = repository.query('SELECT kind FROM nodes WHERE id=? AND deleted_at IS NULL').get(id) as
    | { kind?: unknown }
    | undefined;
  return row ? String(row.kind) : null;
}

export function hasActiveReviewDeck(repository: Repository, reviewDeckId: string): boolean {
  return Boolean(repository.query('SELECT 1 FROM review_decks WHERE id=? AND deleted_at IS NULL').get(reviewDeckId));
}

export function hasReviewCardRow(repository: Repository, id: string): boolean {
  return Boolean(repository.query('SELECT 1 FROM review_cards WHERE node_id=?').get(id));
}

export function insertReviewCardIfMissing(
  repository: Repository,
  id: string,
  algorithmVersion: string,
  stateJson: string,
  now: number,
  deckId: string,
): number {
  return Number(
    repository
      .query(`INSERT OR IGNORE INTO review_cards
        (node_id,algorithm,algorithm_version,state,due_at,updated_at,stage,enabled,review_deck_id)
        VALUES(?,'fsrs',?,?,?,?,0,0,?)`)
      .run(id, algorithmVersion, stateJson, now, now, deckId).changes,
  );
}

export function updateReviewDeckIfChanged(repository: Repository, id: string, reviewDeckId: string): number {
  return Number(
    repository
      .query('UPDATE review_cards SET review_deck_id=? WHERE node_id=? AND review_deck_id<>?')
      .run(reviewDeckId, id, reviewDeckId).changes,
  );
}

export function isReviewCardEnabledFlag(repository: Repository, id: string): boolean {
  return Boolean(
    (repository.query('SELECT enabled FROM review_cards WHERE node_id=?').get(id) as { enabled?: unknown } | undefined)
      ?.enabled,
  );
}

export function insertReadingStateIfMissing(repository: Repository, id: string, now: number, enabled: number): void {
  repository.query('INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?,?,?)').run(id, now, enabled);
}

export function isNodeStudyReadyFlag(repository: Repository, id: string): boolean {
  return Boolean(
    (repository.query('SELECT study_ready FROM nodes WHERE id=?').get(id) as { study_ready?: unknown } | undefined)
      ?.study_ready,
  );
}

export function setScheduleTableEnabled(
  repository: Repository,
  table: 'review_cards' | 'reading_state',
  id: string,
  enabled: boolean,
): void {
  repository.query(`UPDATE ${table} SET enabled=?,revision=revision+1 WHERE node_id=?`).run(enabled ? 1 : 0, id);
}

export function disableReadingState(repository: Repository, id: string): void {
  repository.query('UPDATE reading_state SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
}

export function resetReadingStateToDue(repository: Repository, id: string, now: number): void {
  repository
    .query(
      'UPDATE reading_state SET enabled=1,due_at=?,interval_ms=0,reps=0,last_read_at=NULL,revision=revision+1 WHERE node_id=?',
    )
    .run(now, id);
}

export function resetReviewCardToNew(
  repository: Repository,
  id: string,
  stateJson: string,
  now: number,
  algorithmVersion: string,
): void {
  repository
    .query(`UPDATE review_cards SET state=?,due_at=?,stage=0,day_learning=0,learning_step=0,algorithm_version=?,revision=revision+1
        WHERE node_id=?`)
    .run(stateJson, now, algorithmVersion, id);
}

export function clearCardBuriedUntil(repository: Repository, id: string): void {
  repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(id);
  repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(id);
}

export function setCardHoldRows(repository: Repository, id: string, hold: boolean): void {
  if (hold) {
    repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'hold')").run(id);
    repository.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
    repository.query('UPDATE reading_state SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
  } else {
    repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='hold'").run(id);
    repository.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(id);
  }
}

export function setCardBuriedRows(repository: Repository, id: string, until: number): void {
  repository.query('UPDATE review_cards SET buried_until=?,revision=revision+1 WHERE node_id=?').run(until, id);
  repository.query('UPDATE reading_state SET buried_until=?,revision=revision+1 WHERE node_id=?').run(until, id);
  repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'buried')").run(id);
}

export function hasBuriedTag(repository: Repository, id: string): boolean {
  return Boolean(repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(id));
}

export function deleteBuriedTagAndClear(repository: Repository, id: string): void {
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
  clearCardBuriedUntil(repository, id);
}

export function clampDueAtForUnbury(
  repository: Repository,
  table: 'review_cards' | 'reading_state',
  now: number,
  id: string,
): void {
  repository.query(`UPDATE ${table} SET due_at=MIN(due_at,?),revision=revision+1 WHERE node_id=?`).run(now, id);
}

export function listRelatedReviewCardsToBury(repository: Repository, limit: number, childId: string): SqlRow[] {
  return repository
    .query(`SELECT r.node_id AS id,r.stage,r.due_at AS dueAt,r.revision
    FROM review_cards r JOIN nodes n ON n.id=r.node_id
    WHERE n.deleted_at IS NULL AND n.kind='cloze' AND n.study_ready=1 AND r.enabled=1 AND r.due_at<?
      AND n.id IN(SELECT parent_id FROM card_relations WHERE child_id=? AND kind='memory')`)
    .all(limit, childId) as SqlRow[];
}

export function burySiblingReviewCard(repository: Repository, id: string, limit: number, now: number): void {
  repository
    .query('UPDATE review_cards SET due_at=?,buried_until=?,revision=revision+1,updated_at=? WHERE node_id=?')
    .run(limit, limit, now, id);
  repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'buried')").run(id);
}

export function listExpiredBuriedNodeIds(repository: Repository, now: number): string[] {
  return (
    repository
      .query(`SELECT t.node_id FROM node_tags t
    JOIN nodes n ON n.id=t.node_id
    LEFT JOIN review_cards r ON r.node_id=n.id
    LEFT JOIN reading_state s ON s.node_id=n.id
    WHERE t.tag='buried' AND (
      CASE WHEN n.kind='cloze' AND COALESCE(r.enabled,0)=1
        THEN COALESCE(r.buried_until,0)<=?
        ELSE COALESCE(s.buried_until,0)<=? END
    )`)
      .all(now, now) as Array<{ node_id: unknown }>
  ).map(row => String(row.node_id));
}

export function expireBuriedStateForNode(repository: Repository, id: string, now: number): void {
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
  repository
    .query('UPDATE review_cards SET buried_until=0 WHERE node_id=? AND COALESCE(buried_until,0)<=?')
    .run(id, now);
  repository
    .query('UPDATE reading_state SET buried_until=0 WHERE node_id=? AND COALESCE(buried_until,0)<=?')
    .run(id, now);
}

export function listReviewCardsForReschedule(repository: Repository, filter: string, args: unknown[]): SqlRow[] {
  return repository
    .query(`SELECT r.node_id AS id,r.state,r.due_at,r.review_deck_id AS deckId FROM review_cards r JOIN nodes n ON n.id=r.node_id
    WHERE n.kind='cloze' AND n.deleted_at IS NULL AND r.enabled=1 AND r.stage=2 ${filter}`)
    .all(...(args as Array<string | number | null>)) as SqlRow[];
}

export function updateRescheduledReviewCard(
  repository: Repository,
  id: string,
  due: number,
  stateJson: string,
  now: number,
): void {
  repository
    .query('UPDATE review_cards SET due_at=?,state=?,revision=revision+1,updated_at=? WHERE node_id=?')
    .run(due, stateJson, now, id);
}

export function updateNodeAnchorHighlight(repository: Repository, id: string, highlight: string): void {
  repository.query("UPDATE nodes SET anchor=json_set(anchor,'$.highlight',?) WHERE id=?").run(highlight, id);
}

export function updateNodeAnchorJson(repository: Repository, id: string, anchorJson: string): void {
  repository.query('UPDATE nodes SET anchor=? WHERE id=?').run(anchorJson, id);
}

export function updateNodeKindAndStudyReady(
  repository: Repository,
  id: string,
  kind: string,
  studyReadyFlag: number,
  updatedAtIso: string,
): void {
  repository
    .query('UPDATE nodes SET kind=?,study_ready=?,updated_at=? WHERE id=?')
    .run(kind, studyReadyFlag, updatedAtIso, id);
}

export function clearCardStudyHistory(repository: Repository, id: string): void {
  for (const table of ['review_log', 'reading_log', 'study_operations']) {
    repository.query(`DELETE FROM ${table} WHERE node_id=?`).run(id);
  }
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='leech'").run(id);
}
