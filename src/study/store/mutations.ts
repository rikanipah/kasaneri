/** 学习域写入 SQL 集合，收拢优先级修改、操作日志记录及 FSRS 评分持久化。 */
import type { TodoOrigin } from '../../core/todo-cycle';
import type { ReviewSettings } from '../../core/settings';
import type { Repository } from '../../core/model';
import { appendSyncOp } from '../../sync/op-reducers';
import { localClearId, ratingObservation } from '../../sync/store';
import { readSchedule, sameSchedule, type Schedule, writeSchedule } from '../../sync/op-reducers';
import { getRawReadingStateRow, hasLeechTag } from './queries';

export interface LeechEffectRecord {
  previous: {
    tag: boolean;
    reviewEnabled: number;
    pushEnabled: number;
    pushDueAt: number;
    pushIntervalMs: number;
    pushReps: number;
    pushLastReadAt: number | null;
  };
  after: {
    tag: boolean;
    reviewEnabled: number;
    pushEnabled: number;
    pushDueAt: number;
    pushIntervalMs: number;
    pushReps: number;
    pushLastReadAt: number | null;
  };
}

export interface WriteFsrsGradeInput {
  nodeId: string;
  reviewDeckId: string;
  profile: ReviewSettings;
  rating: 1 | 2 | 3 | 4;
  now: number;
  eventId: string;
  version: string;
  beforeStateJson: string;
  afterStateJson: string;
  dueAt: number;
  stage: number;
  dayLearning: number;
  learningStep: number;
  lapsesBefore: number;
  lapsesAfter: number;
  revlog: unknown;
  details: object;
  pauseDueAt: number;
  pauseOrigin: TodoOrigin;
}

export interface InsertStudyOperationInput {
  nodeId: string;
  eventId: string;
  sessionId: string;
  kind: 'fsrs' | 'reading';
  now: number;
  before: object;
  after: object;
}

type Writer<Sql extends string> = { readonly query: (sql: Sql) => Pick<ReturnType<Repository['query']>, 'run'> };

const saveDeckSettingsOverridesSql =
  'INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?) ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at';
export function saveDeckSettingsOverrides(
  repository: Writer<typeof saveDeckSettingsOverridesSql>,
  folderId: string,
  overridesJson: string,
  now: number,
): void {
  repository.query(saveDeckSettingsOverridesSql).run(folderId, overridesJson, now);
}

const deleteDeckSettingsOverridesSql = 'DELETE FROM deck_settings WHERE folder_id=?';
export function deleteDeckSettingsOverrides(
  repository: Writer<typeof deleteDeckSettingsOverridesSql> &
    Pick<Repository, 'transaction' | 'ascendingTodoPriority'> & {
      setSetting(key: `deckSyncReset:${string}`, value: true): void;
    },
  folderId: string,
): void {
  repository.transaction(() => {
    const deletion = repository.query(deleteDeckSettingsOverridesSql).run(folderId);
    if (repository.ascendingTodoPriority && deletion.changes) repository.setSetting(`deckSyncReset:${folderId}`, true);
  });
}

const updateNodePrioritySql = 'UPDATE nodes SET priority=? WHERE id=? AND deleted_at IS NULL';
export function updateNodePriority(
  repository: Writer<typeof updateNodePrioritySql>,
  id: string,
  priority: number | null,
): boolean {
  return repository.query(updateNodePrioritySql).run(priority, id).changes > 0;
}

const updateReadingPositionSql = 'UPDATE reading_state SET reading_position=? WHERE node_id=?';
export function updateReadingPosition(
  repository: Writer<typeof updateReadingPositionSql>,
  id: string,
  position: number,
): void {
  repository.query(updateReadingPositionSql).run(Math.min(1e8, Math.max(0, Math.floor(Number(position)))), id);
}

const dropBuriedTag = "DELETE FROM node_tags WHERE node_id=? AND tag='buried'";
const clearReviewBurial = 'UPDATE review_cards SET buried_until=0 WHERE node_id=?';
const clearReadingBurial = 'UPDATE reading_state SET buried_until=0 WHERE node_id=?';
type ClearBurial = Writer<typeof clearReviewBurial | typeof clearReadingBurial>;
type UndoAccess = Pick<Repository, 'transaction'> &
  Parameters<typeof readSchedule>[0] &
  Parameters<typeof writeSchedule>[0];
type UndoActions = {
  assertScheduleUndo(id: string, eventId: string | undefined, before: Schedule, after: Schedule): void;
  recordScheduleUndo(id: string, at: number, before: Schedule, after: Schedule, eventId?: string): void;
};
export function clearBuriedOnGrade(
  repository: Parameters<typeof readSchedule>[0] & ClearBurial & Writer<typeof dropBuriedTag>,
  nodeId: string,
  now: number,
  recordTagChange: (id: string, at: number, before: Schedule, after: Schedule) => void,
): void {
  const tagsBefore = readSchedule(repository, nodeId)!;
  repository.query(dropBuriedTag).run(nodeId);
  repository.query(clearReviewBurial).run(nodeId);
  repository.query(clearReadingBurial).run(nodeId);
  recordTagChange(nodeId, now, tagsBefore, readSchedule(repository, nodeId)!);
}

const disableReview = 'UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?';
const enableReading = 'UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?';
export function undoPauseSchedule(
  repository: UndoAccess & Writer<typeof disableReview | typeof enableReading>,
  now: () => number,
  change: { id: string; before: Schedule; after: Schedule; eventId?: string },
  actions: UndoActions & { recordStudyChange(id: string, at: number, before: Schedule, after: Schedule): void },
): boolean {
  let stale = false;
  repository.transaction(() => {
    // 清除不可逆：只有产生于清除之后的暂停操作可以回退，旧请求不得把已清除的旧状态写回。
    actions.assertScheduleUndo(change.id, change.eventId, change.before, change.after);
    const current = readSchedule(repository, change.id);
    if (!current) return;
    if (sameSchedule(current, change.after)) {
      writeSchedule(repository, change.id, change.before);
      actions.recordScheduleUndo(change.id, now(), current, change.before, change.eventId);
      return;
    }
    stale = true;
    const at = now();
    repository.query(disableReview).run(change.id);
    repository.query(enableReading).run(change.id);
    const after = readSchedule(repository, change.id);
    if (current && after) actions.recordStudyChange(change.id, at, current, after);
  });
  return stale;
}

export function undoBurySchedule(
  repository: UndoAccess & ClearBurial & Pick<Repository, 'getNode'>,
  now: () => number,
  change: { id: string; before: Schedule; after: Schedule; eventId?: string },
  errorMessage: string,
  actions: UndoActions,
): void {
  repository.transaction(() => {
    const current = readSchedule(repository, change.id);
    // 清除不可逆：只有产生于清除之后的搁置操作可以回退。
    actions.assertScheduleUndo(change.id, change.eventId, change.before, change.after);
    if (
      !repository.getNode(change.id) ||
      !current ||
      !sameSchedule(current, change.after) ||
      current.reading.due_at !== change.after.reading.due_at ||
      current.review?.due_at !== change.after.review?.due_at
    ) {
      throw Error(errorMessage);
    }
    writeSchedule(repository, change.id, change.before);
    repository.query(clearReviewBurial).run(change.id);
    repository.query(clearReadingBurial).run(change.id);
    actions.recordScheduleUndo(change.id, now(), current, change.before, change.eventId);
  });
}

export function withOperationSnapshot(
  repository: Parameters<typeof hasLeechTag>[0] &
    Parameters<typeof getRawReadingStateRow>[0] & {
      getSetting(key: `readingPendingGrade:${string}`): unknown;
    },
  nodeId: string,
  row: object,
): object {
  return {
    ...row,
    _leech: hasLeechTag(repository, nodeId),
    ...('interval_ms' in row ? { _pendingGrade: repository.getSetting(`readingPendingGrade:${nodeId}`) ?? null } : {}),
    _push: getRawReadingStateRow(repository, nodeId) ?? null,
  };
}

const insertStudyOperationSql =
  'INSERT INTO study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,?,?,?,?)';
export function insertStudyOperation(
  repository: Writer<typeof insertStudyOperationSql> &
    Parameters<typeof withOperationSnapshot>[0] &
    Parameters<typeof localClearId>[0] &
    Parameters<typeof appendSyncOp>[0],
  input: InsertStudyOperationInput,
): void {
  const afterSnapshot = {
    ...withOperationSnapshot(repository, input.nodeId, input.after),
    _localClear: localClearId(repository, input.nodeId),
  };
  repository
    .query(insertStudyOperationSql)
    .run(
      input.eventId,
      input.sessionId,
      input.nodeId,
      input.kind,
      input.now,
      JSON.stringify(input.before),
      JSON.stringify(afterSnapshot),
    );
  appendSyncOp(repository, 'study', input.eventId);
}

export interface PauseOriginChange {
  before: unknown;
  after: TodoOrigin;
}

const gradeReview =
  'UPDATE review_cards SET state=?,due_at=?,stage=?,day_learning=?,learning_step=?,revision=revision+1,algorithm_version=?,updated_at=? WHERE node_id=?';
const markLeech = "INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'leech')";
const pauseReview = 'UPDATE review_cards SET enabled=0 WHERE node_id=?';
const resumeReading =
  'UPDATE reading_state SET enabled=1,due_at=?,interval_ms=0,reps=0,last_read_at=NULL,revision=revision+1 WHERE node_id=?';
const insertReview =
  'INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,?,?,?,?)';
export function writeFsrsGradeResult(
  repository: Writer<
    typeof gradeReview | typeof markLeech | typeof pauseReview | typeof resumeReading | typeof insertReview
  > &
    Pick<Repository, 'ascendingTodoPriority'> &
    Parameters<typeof readSchedule>[0] &
    Parameters<typeof ratingObservation>[0] &
    Parameters<typeof appendSyncOp>[0] & {
      getSetting(key: `todoOrigin:${string}`): unknown;
      setSetting(key: `todoOrigin:${string}`, value: TodoOrigin): void;
    },
  input: WriteFsrsGradeInput,
  decisionEnrollmentId: (id: string, before: string, previous?: unknown) => string | undefined,
): { reviewEnabled: number; leechEffect?: LeechEffectRecord; pauseChange?: PauseOriginChange } {
  repository
    .query(gradeReview)
    .run(
      input.afterStateJson,
      input.dueAt,
      input.stage,
      input.dayLearning,
      input.learningStep,
      input.version,
      input.now,
      input.nodeId,
    );

  const threshold = input.profile.leechThreshold;
  let leechEffect: LeechEffectRecord | undefined;
  let reviewEnabled = 1;
  let pauseChange: PauseOriginChange | undefined;
  if (
    input.rating === 1 &&
    input.lapsesAfter > input.lapsesBefore &&
    threshold > 0 &&
    input.lapsesAfter >= threshold &&
    (input.lapsesAfter - threshold) % Math.ceil(threshold / 2) === 0
  ) {
    const previous = readSchedule(repository, input.nodeId)!;
    repository.query(markLeech).run(input.nodeId);
    if (input.profile.leechAction === 'suspend') {
      reviewEnabled = 0;
      repository.query(pauseReview).run(input.nodeId);
      repository.query(resumeReading).run(input.pauseDueAt, input.nodeId);
      if (repository.ascendingTodoPriority) {
        const key = `todoOrigin:${input.nodeId}` as const;
        pauseChange = { before: repository.getSetting(key), after: input.pauseOrigin };
        repository.setSetting(key, input.pauseOrigin);
      }
    }
    const after = readSchedule(repository, input.nodeId)!;
    leechEffect = {
      previous: {
        tag: previous.leech,
        reviewEnabled: previous.review!.enabled,
        pushEnabled: previous.reading.enabled,
        pushDueAt: previous.reading.due_at,
        pushIntervalMs: previous.reading.interval_ms,
        pushReps: previous.reading.reps,
        pushLastReadAt: previous.reading.last_read_at,
      },
      after: {
        tag: after.leech,
        reviewEnabled: after.review!.enabled,
        pushEnabled: after.reading.enabled,
        pushDueAt: after.reading.due_at,
        pushIntervalMs: after.reading.interval_ms,
        pushReps: after.reading.reps,
        pushLastReadAt: after.reading.last_read_at,
      },
    };
  }

  const observation = repository.ascendingTodoPriority
    ? ratingObservation(repository, input.nodeId, input.eventId)
    : undefined;
  repository.query(insertReview).run(
    input.eventId,
    input.nodeId,
    input.now,
    input.rating,
    input.version,
    input.beforeStateJson,
    input.afterStateJson,
    JSON.stringify({
      revlog: input.revlog,
      settings: input.profile,
      deckId: input.reviewDeckId,
      ...input.details,
      decisionEnrollmentId: decisionEnrollmentId(input.nodeId, input.beforeStateJson, observation?.previous),
      clearObservation: observation,
      leechEffect,
    }),
  );
  appendSyncOp(repository, 'review', input.eventId);
  return { reviewEnabled, leechEffect, pauseChange };
}

// 关联边的增删改各自只执行对应的一条语句。
const insertRelatedEdgeRowSql =
  "INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?,?,'related',?,?,?)";
export function insertRelatedEdgeRow(
  repository: Writer<typeof insertRelatedEdgeRowSql>,
  parentId: string,
  childId: string,
  sourceId: string | null,
  anchorJson: string | null,
  relatedRole: 'parent' | 'child' | 'sibling' | null,
): void {
  repository.query(insertRelatedEdgeRowSql).run(parentId, childId, sourceId, anchorJson, relatedRole);
}

const updateRelatedEdgeRowSql =
  "UPDATE card_relations SET source_id=?,anchor=?,related_role=? WHERE parent_id=? AND child_id=? AND kind='related'";
export function updateRelatedEdgeRow(
  repository: Writer<typeof updateRelatedEdgeRowSql>,
  parentId: string,
  childId: string,
  sourceId: string | null,
  anchorJson: string | null,
  relatedRole: 'parent' | 'child' | 'sibling' | null,
): void {
  repository.query(updateRelatedEdgeRowSql).run(sourceId, anchorJson, relatedRole, parentId, childId);
}

const deleteRelatedEdgeRowSql = "DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'";
export function deleteRelatedEdgeRow(
  repository: Writer<typeof deleteRelatedEdgeRowSql>,
  parentId: string,
  childId: string,
): number {
  return Number(repository.query(deleteRelatedEdgeRowSql).run(parentId, childId).changes);
}
