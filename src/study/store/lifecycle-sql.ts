/** 学习生命周期存储：承接卡片登记、启停、搁置、留存、重排与类型转换 SQL。 */
import { retireCardHistory } from '../../sync/store';
import { t } from '../../core/i18n';
import type { StatementSync } from 'node:sqlite';
import type { HoldEvidence } from '../../core/model';

// 生命周期读取只开放对应的固定语句及取数方法。留存证据不需要直接访问数据库。
type Reader<Sql extends string, Method extends 'get' | 'all' = 'get'> = {
  readonly query: (sql: Sql) => Pick<StatementSync, Method>;
};
type Writer<Sql extends string> = {
  readonly query: (sql: Sql) => Pick<StatementSync, 'run'>;
};
type ScheduleTable = 'review_cards' | 'reading_state';
type HoldReader = {
  readonly reading: { readonly holdEvidence: (id: string, held: true) => HoldEvidence };
};

export type RelatedReviewCardToBuryRow = {
  id: string;
  stage: number;
  dueAt: number;
  revision: number;
};

const activeNodeKindSql = 'SELECT kind FROM nodes WHERE id=? AND deleted_at IS NULL';
export function getActiveNodeKind(repository: Reader<typeof activeNodeKindSql>, id: string): string | null {
  const row = repository.query(activeNodeKindSql).get(id);
  return row ? String(row.kind) : null;
}

const activeDeckSql = 'SELECT 1 FROM review_decks WHERE id=? AND deleted_at IS NULL';
export function hasActiveReviewDeck(repository: Reader<typeof activeDeckSql>, reviewDeckId: string): boolean {
  return Boolean(repository.query(activeDeckSql).get(reviewDeckId));
}

const reviewExistsSql = 'SELECT 1 FROM review_cards WHERE node_id=?';
export function hasReviewCardRow(repository: Reader<typeof reviewExistsSql>, id: string): boolean {
  return Boolean(repository.query(reviewExistsSql).get(id));
}

const insertReviewSql = `INSERT OR IGNORE INTO review_cards
        (node_id,algorithm,algorithm_version,state,due_at,updated_at,stage,enabled,review_deck_id)
        VALUES(?,'fsrs',?,?,?,?,0,0,?)`;
export function insertReviewCardIfMissing(
  repository: Writer<typeof insertReviewSql>,
  id: string,
  algorithmVersion: string,
  stateJson: string,
  now: number,
  deckId: string,
): number {
  return Number(repository.query(insertReviewSql).run(id, algorithmVersion, stateJson, now, now, deckId).changes);
}

const changeDeckSql = 'UPDATE review_cards SET review_deck_id=? WHERE node_id=? AND review_deck_id<>?';
export function updateReviewDeckIfChanged(
  repository: Writer<typeof changeDeckSql>,
  id: string,
  reviewDeckId: string,
): number {
  return Number(repository.query(changeDeckSql).run(reviewDeckId, id, reviewDeckId).changes);
}

const reviewEnabledSql = 'SELECT enabled FROM review_cards WHERE node_id=?';
export function isReviewCardEnabledFlag(repository: Reader<typeof reviewEnabledSql>, id: string): boolean {
  return Boolean(repository.query(reviewEnabledSql).get(id)?.enabled);
}

const insertReadingSql = 'INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?,?,?)';
export function insertReadingStateIfMissing(
  repository: Writer<typeof insertReadingSql>,
  id: string,
  now: number,
  enabled: number,
): boolean {
  return repository.query(insertReadingSql).run(id, now, enabled).changes > 0;
}

export function setScheduleTableEnabled(
  repository: Writer<`UPDATE ${ScheduleTable} SET enabled=?,revision=revision+1 WHERE node_id=?`>,
  table: ScheduleTable,
  id: string,
  enabled: boolean,
): void {
  repository.query(`UPDATE ${table} SET enabled=?,revision=revision+1 WHERE node_id=?`).run(enabled ? 1 : 0, id);
}

const disableReadingSql = 'UPDATE reading_state SET enabled=0,revision=revision+1 WHERE node_id=?';
export function disableReadingState(repository: Writer<typeof disableReadingSql>, id: string): void {
  repository.query(disableReadingSql).run(id);
}

const pauseReadingSql =
  'UPDATE reading_state SET enabled=1,due_at=?,interval_ms=0,reps=0,last_read_at=NULL,revision=revision+1 WHERE node_id=?';
export function resetReadingStateForPause(repository: Writer<typeof pauseReadingSql>, id: string, dueAt: number): void {
  repository.query(pauseReadingSql).run(dueAt, id);
}

const enableClozeSql = 'UPDATE nodes SET study_ready=1,push_ready=1 WHERE id=? AND (study_ready<>1 OR push_ready<>1)';
export function markClozeStudyEnabled(repository: Writer<typeof enableClozeSql>, id: string): void {
  repository.query(enableClozeSql).run(id);
}

const newReviewSql = `UPDATE review_cards SET state=?,due_at=?,stage=0,day_learning=0,learning_step=0,algorithm_version=?,revision=revision+1
        WHERE node_id=?`;
export function resetReviewCardToNew(
  repository: Writer<typeof newReviewSql>,
  id: string,
  stateJson: string,
  now: number,
  algorithmVersion: string,
): void {
  repository.query(newReviewSql).run(stateJson, now, algorithmVersion, id);
}

type ClearBurialSql = `UPDATE ${ScheduleTable} SET buried_until=0 WHERE node_id=?`;
type DeleteBuriedTagSql = "DELETE FROM node_tags WHERE node_id=? AND tag='buried'";
export function clearCardBuriedUntil(repository: Writer<ClearBurialSql>, id: string): void {
  repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(id);
  repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(id);
}

export type PreHoldRestoreState =
  | { readonly reviewEnabled: true; readonly pushEnabled: false }
  | { readonly reviewEnabled: false; readonly pushEnabled: boolean };

const restoreQueues = {
  review: { reviewEnabled: true, pushEnabled: false },
  todo: { reviewEnabled: false, pushEnabled: true },
  stop: { reviewEnabled: false, pushEnabled: true },
  completed: { reviewEnabled: false, pushEnabled: false },
  disabled: { reviewEnabled: false, pushEnabled: false },
  missing: null,
  invalid: null,
  conflict: null,
} satisfies Record<HoldEvidence['status'], PreHoldRestoreState | null>;

/** 本库最近一次有效留存切换。写入顺序不受本机回拨影响，不代表跨端因果。 */
export function currentHoldEntry(repository: HoldReader, id: string) {
  const source = repository.reading.holdEvidence(id, true);
  return source.event && Object.hasOwn(restoreQueues, source.status) && restoreQueues[source.status]
    ? { event_id: source.event }
    : undefined;
}

export function queryPreHoldRestoreState(repository: HoldReader, id: string): PreHoldRestoreState {
  const { status } = repository.reading.holdEvidence(id, true);
  const restore = Object.hasOwn(restoreQueues, status) && restoreQueues[status];
  if (!restore) throw Error(t('留存前的状态缺失或冲突，已保留原状。'));
  return { ...restore };
}

type HoldSql =
  | "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'hold')"
  | "DELETE FROM node_tags WHERE node_id=? AND tag='hold'"
  | `UPDATE ${ScheduleTable} SET enabled=0,revision=revision+1 WHERE node_id=? AND enabled<>0`
  | `UPDATE ${ScheduleTable} SET enabled=?,revision=revision+1 WHERE node_id=? AND enabled<>?`;
export function setCardHoldRows(repository: Writer<HoldSql>, id: string, change: 'hold' | PreHoldRestoreState): void {
  if (change === 'hold') {
    repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'hold')").run(id);
    repository.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=? AND enabled<>0').run(id);
    repository.query('UPDATE reading_state SET enabled=0,revision=revision+1 WHERE node_id=? AND enabled<>0').run(id);
  } else {
    repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='hold'").run(id);
    const reviewEnabled = change.reviewEnabled ? 1 : 0;
    const pushEnabled = change.reviewEnabled ? 0 : change.pushEnabled ? 1 : 0;
    repository
      .query('UPDATE review_cards SET enabled=?,revision=revision+1 WHERE node_id=? AND enabled<>?')
      .run(reviewEnabled, id, reviewEnabled);
    repository
      .query('UPDATE reading_state SET enabled=?,revision=revision+1 WHERE node_id=? AND enabled<>?')
      .run(pushEnabled, id, pushEnabled);
  }
}

type BurySql =
  | `UPDATE ${ScheduleTable} SET buried_until=?,revision=revision+1 WHERE node_id=?`
  | "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'buried')";
export function setCardBuriedRows(repository: Writer<BurySql>, id: string, until: number): void {
  repository.query('UPDATE review_cards SET buried_until=?,revision=revision+1 WHERE node_id=?').run(until, id);
  repository.query('UPDATE reading_state SET buried_until=?,revision=revision+1 WHERE node_id=?').run(until, id);
  repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'buried')").run(id);
}

const heldSql = "SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'";
export function hasHoldTag(repository: Reader<typeof heldSql>, id: string): boolean {
  return Boolean(repository.query(heldSql).get(id));
}

const buriedSql = "SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'";
export function hasBuriedTag(repository: Reader<typeof buriedSql>, id: string): boolean {
  return Boolean(repository.query(buriedSql).get(id));
}

export function deleteBuriedTagAndClear(repository: Writer<DeleteBuriedTagSql | ClearBurialSql>, id: string): void {
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
  clearCardBuriedUntil(repository, id);
}

const parentsToBurySql = `SELECT p.node_id AS id,p.stage,p.due_at AS dueAt,p.revision
    FROM card_dependency_overrides o
    JOIN review_cards p ON p.node_id=o.dependent_id
    JOIN nodes n ON n.id=p.node_id
    WHERE o.prerequisite_id=? AND o.mode='require'
      AND n.deleted_at IS NULL AND n.kind='cloze'
      AND p.enabled=1 AND p.due_at<? AND COALESCE(p.buried_until,0)<=?
      AND NOT EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=p.node_id AND t.tag='buried')
    ORDER BY p.due_at,p.node_id`;
export function listDirectPrerequisiteParentsToBury(
  repository: Reader<typeof parentsToBurySql, 'all'>,
  childId: string,
  limit: number,
  now: number,
): RelatedReviewCardToBuryRow[] {
  return repository.query(parentsToBurySql).all(childId, limit, now) as RelatedReviewCardToBuryRow[];
}

const selectedChildSql = `SELECT 1 FROM review_cards p
        WHERE p.node_id=? AND p.enabled=1 AND p.stage IN(1,3)
          AND EXISTS(
            SELECT 1 FROM review_log child
            JOIN review_log parent ON parent.event_id=json_extract(child.details,'$.parentEventId')
            WHERE child.node_id=? AND child.undone_at IS NULL
              AND json_extract(child.details,'$.source')='selected_child_again'
              AND parent.node_id=p.node_id AND parent.undone_at IS NULL
              AND parent.event_id=(
                SELECT last.event_id FROM review_log last
                WHERE last.node_id=p.node_id AND last.undone_at IS NULL
                ORDER BY last.reviewed_at DESC,last.rowid DESC LIMIT 1
              )
          ) LIMIT 1`;
export function isSelectedChildInParentShortTerm(
  repository: Reader<typeof selectedChildSql>,
  childId: string,
  parentId: string,
): boolean {
  return Boolean(repository.query(selectedChildSql).get(parentId, childId));
}

const expiredBurialsSql = `SELECT t.node_id FROM node_tags t
    JOIN nodes n ON n.id=t.node_id
    LEFT JOIN review_cards r ON r.node_id=n.id
    LEFT JOIN reading_state s ON s.node_id=n.id
    WHERE t.tag='buried' AND (
      CASE WHEN n.kind='cloze' AND COALESCE(r.enabled,0)=1
        THEN COALESCE(r.buried_until,0)<=?
        ELSE COALESCE(s.buried_until,0)<=? END
    )`;
export function listExpiredBuriedNodeIds(repository: Reader<typeof expiredBurialsSql, 'all'>, now: number): string[] {
  return repository
    .query(expiredBurialsSql)
    .all(now, now)
    .map(row => String(row.node_id));
}

type ExpireBurialSql =
  | DeleteBuriedTagSql
  | `UPDATE ${ScheduleTable} SET buried_until=0 WHERE node_id=? AND COALESCE(buried_until,0)<=?`;
export function expireBuriedStateForNode(repository: Writer<ExpireBurialSql>, id: string, now: number): void {
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
  repository
    .query('UPDATE review_cards SET buried_until=0 WHERE node_id=? AND COALESCE(buried_until,0)<=?')
    .run(id, now);
  repository
    .query('UPDATE reading_state SET buried_until=0 WHERE node_id=? AND COALESCE(buried_until,0)<=?')
    .run(id, now);
}

const rescheduleSql = 'UPDATE review_cards SET due_at=?,state=?,revision=revision+1,updated_at=? WHERE node_id=?';
export function updateRescheduledReviewCard(
  repository: Writer<typeof rescheduleSql>,
  id: string,
  due: number,
  stateJson: string,
  now: number,
): void {
  repository.query(rescheduleSql).run(due, stateJson, now, id);
}

const highlightSql = "UPDATE nodes SET anchor=json_set(anchor,'$.highlight',?) WHERE id=?";
export function updateNodeAnchorHighlight(
  repository: Writer<typeof highlightSql>,
  id: string,
  highlight: string,
): void {
  repository.query(highlightSql).run(highlight, id);
}

const nodeAnchorSql = 'UPDATE nodes SET anchor=? WHERE id=?';
export function updateNodeAnchorJson(repository: Writer<typeof nodeAnchorSql>, id: string, anchorJson: string): void {
  repository.query(nodeAnchorSql).run(anchorJson, id);
}

const nodeKindSql = 'UPDATE nodes SET kind=?,study_ready=?,push_ready=?,updated_at=? WHERE id=?';
export function updateNodeKindAndStudyReady(
  repository: Writer<typeof nodeKindSql>,
  id: string,
  kind: string,
  studyReadyFlag: number,
  updatedAtIso: string,
): void {
  repository.query(nodeKindSql).run(kind, studyReadyFlag, studyReadyFlag, updatedAtIso, id);
}

const historyTables = ['review_log', 'reading_log', 'study_operations', 'anki_review_log'] as const;
type ClearHistoryWriter = Parameters<typeof retireCardHistory>[0] &
  Writer<
    | ClearBurialSql
    | `DELETE FROM ${(typeof historyTables)[number]} WHERE node_id=?`
    | "DELETE FROM node_tags WHERE node_id=? AND tag='leech'"
    | "DELETE FROM node_tags WHERE node_id=? AND tag='later'"
  >;

export function clearCardStudyHistory(repository: ClearHistoryWriter, id: string): void {
  retireCardHistory(repository, id);
  clearCardBuriedUntil(repository, id);
  // 原始 Anki 评分按明确的本卡归属清除，不按共享来源、外部卡号或牌组推断归属。
  for (const table of historyTables) {
    repository.query(`DELETE FROM ${table} WHERE node_id=?`).run(id);
  }
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='leech'").run(id);
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='later'").run(id);
}

export type DirectChildAnchorRow = {
  id: string;
  anchor: string;
};

export type DirectedRelatedAnchorRow = {
  parentId: string;
  childId: string;
  anchor: string;
};

export type RequiredPrerequisiteRow = {
  prerequisiteId: string;
  dependentId: string;
  origin: string;
  dependentAnchor: string | null;
  prerequisiteAnchor: string | null;
};

export type RelatedEdgeRow = {
  parentId: string;
  childId: string;
  sourceId: string | null;
  anchor: string | null;
  relatedRole: 'parent' | 'child' | 'sibling' | null;
};

const childAnchorsSql =
  "SELECT id,anchor FROM nodes WHERE source_id=? AND kind IN ('material','cloze','topic') AND anchor IS NOT NULL AND deleted_at IS NULL";
export function listDirectChildAnchorRows(
  repository: Reader<typeof childAnchorsSql, 'all'>,
  sourceId: string,
): DirectChildAnchorRow[] {
  return repository
    .query(childAnchorsSql)
    .all(sourceId)
    .map(row => ({ id: String(row.id), anchor: String(row.anchor) }));
}

const relatedAnchorsSql =
  "SELECT parent_id,child_id,anchor FROM card_relations WHERE kind='related' AND source_id=? AND anchor IS NOT NULL";
export function listDirectedRelatedAnchorRows(
  repository: Reader<typeof relatedAnchorsSql, 'all'>,
  sourceId: string,
): DirectedRelatedAnchorRow[] {
  return repository
    .query(relatedAnchorsSql)
    .all(sourceId)
    .map(row => ({
      parentId: String(row.parent_id),
      childId: String(row.child_id),
      anchor: String(row.anchor),
    }));
}

const relatedAnchorSql = "UPDATE card_relations SET anchor=? WHERE parent_id=? AND child_id=? AND kind='related'";
export function updateRelatedAnchorJson(
  repository: Writer<typeof relatedAnchorSql>,
  parentId: string,
  childId: string,
  anchorJson: string | null,
): void {
  repository.query(relatedAnchorSql).run(anchorJson, parentId, childId);
}

const requiredOverridesSql = `SELECT prerequisite_id,dependent_id,origin,dependent_anchor,prerequisite_anchor
        FROM card_dependency_overrides
        WHERE mode='require' AND (dependent_id=? OR prerequisite_id=?)
        ORDER BY dependent_id,prerequisite_id`;
export function listRequiredPrerequisiteOverridesForNode(
  repository: Reader<typeof requiredOverridesSql, 'all'>,
  id: string,
): RequiredPrerequisiteRow[] {
  return repository
    .query(requiredOverridesSql)
    .all(id, id)
    .map(row => ({
      prerequisiteId: String(row.prerequisite_id),
      dependentId: String(row.dependent_id),
      origin: String(row.origin || 'manual'),
      dependentAnchor: row.dependent_anchor == null ? null : String(row.dependent_anchor),
      prerequisiteAnchor: row.prerequisite_anchor == null ? null : String(row.prerequisite_anchor),
    }));
}

const deleteOverrideSql =
  "DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=? AND mode='require'";
export function deletePrerequisiteOverrideRow(
  repository: Writer<typeof deleteOverrideSql>,
  prerequisiteId: string,
  dependentId: string,
): number {
  return Number(repository.query(deleteOverrideSql).run(prerequisiteId, dependentId).changes);
}

const restoreOverrideSql = `INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin,dependent_anchor,prerequisite_anchor)
      VALUES(?,?,'require',?,?,?)
      ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET
        mode='require',
        origin=excluded.origin,
        dependent_anchor=excluded.dependent_anchor,
        prerequisite_anchor=excluded.prerequisite_anchor`;
export function restorePrerequisiteOverrideRow(
  repository: Writer<typeof restoreOverrideSql>,
  row: RequiredPrerequisiteRow,
): void {
  repository
    .query(restoreOverrideSql)
    .run(row.prerequisiteId, row.dependentId, row.origin, row.dependentAnchor, row.prerequisiteAnchor);
}

const relatedEdgeSql =
  "SELECT parent_id,child_id,source_id,anchor,related_role FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'";
export function readRelatedEdgeRow(
  repository: Reader<typeof relatedEdgeSql>,
  parentId: string,
  childId: string,
): RelatedEdgeRow | null {
  const row = repository.query(relatedEdgeSql).get(parentId, childId);
  if (!row) return null;
  const role =
    row.related_role === 'parent' || row.related_role === 'child' || row.related_role === 'sibling'
      ? row.related_role
      : null;
  return {
    parentId: String(row.parent_id),
    childId: String(row.child_id),
    sourceId: row.source_id == null ? null : String(row.source_id),
    anchor: row.anchor == null ? null : String(row.anchor),
    relatedRole: role,
  };
}

const defaultPrioritySql = 'UPDATE nodes SET priority=? WHERE id=? AND deleted_at IS NULL';
/** 仅归零时恢复操作当时的默认优先度；身份、牌组与层级不动。 */
export function resetNodePriorityToDefault(
  repository: Writer<typeof defaultPrioritySql>,
  id: string,
  priority: number,
): void {
  repository.query(defaultPrioritySql).run(priority, id);
}

const holdUndoSql = `SELECT node_id, event_id, before_state, after_state
    FROM study_operations s WHERE node_id IN (SELECT value FROM json_each(?))
      AND session_id='sync-schedule-v1' AND undone_at IS NULL
      AND json_extract(after_state,'$.localGroup')=? AND json_extract(after_state,'$.batch.size')=?
      AND NOT EXISTS(SELECT 1 FROM study_operations n WHERE n.node_id=s.node_id AND n.rowid>s.rowid
        AND n.undone_at IS NULL AND json_extract(n.after_state,'$.compensation') IS NOT 1)`;
export function holdUndoEvents(
  repository: Reader<typeof holdUndoSql, 'all'>,
  ids: string[],
  group: string,
  hold: boolean,
) {
  const rows = repository.query(holdUndoSql).all(JSON.stringify(ids), group, ids.length) as Array<{
    node_id: string;
    event_id: string;
    before_state: string;
    after_state: string;
  }>;
  const events = new Map<string, string>();
  for (const row of rows) {
    const before = JSON.parse(row.before_state),
      after = JSON.parse(JSON.parse(row.after_state).schedule);
    if (!!before.hold === hold && !!after.hold !== hold) events.set(row.node_id, row.event_id);
  }
  if (rows.length !== ids.length || events.size !== ids.length || ids.some(id => !events.has(id)))
    throw Error(t('卡片的排程已变化，无法撤销。'));
  return events;
}
