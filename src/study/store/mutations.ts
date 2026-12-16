/** 学习域写入 SQL 集合，收拢优先级修改、操作日志记录及 FSRS 评分持久化。 */
import type { TodoOrigin } from '../../core/todo-cycle';
import type { ReviewSettings } from '../../core/settings';
import type { Repository } from '../../core/model';
import { appendSyncOp, decisionEnrollmentId } from '../../sync/op-reducers';
import { localClearId, ratingObservation } from '../../sync/store';
import { assertScheduleUndo, recordScheduleUndo } from '../../sync/op-reducers';
import {
  readSchedule,
  recordStudyChange,
  recordTagChange,
  sameSchedule,
  type Schedule,
  writeSchedule,
} from '../../sync/op-reducers';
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

export function saveDeckSettingsOverrides(
  repository: Repository,
  folderId: string,
  overridesJson: string,
  now: number,
): void {
  repository
    .query(
      'INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?) ON CONFLICT(folder_id) DO UPDATE SET overrides=excluded.overrides,updated_at=excluded.updated_at',
    )
    .run(folderId, overridesJson, now);
}

export function deleteDeckSettingsOverrides(repository: Repository, folderId: string): void {
  repository.transaction(() => {
    const deletion = repository.query('DELETE FROM deck_settings WHERE folder_id=?').run(folderId);
    if (repository.ascendingTodoPriority && deletion.changes) repository.setSetting('deckSyncReset:' + folderId, true);
  });
}

export function updateNodePriority(repository: Repository, id: string, priority: number | null): boolean {
  return (
    repository.query('UPDATE nodes SET priority=? WHERE id=? AND deleted_at IS NULL').run(priority, id).changes > 0
  );
}

export function updateReadingPosition(repository: Repository, id: string, position: number): void {
  repository
    .query('UPDATE reading_state SET reading_position=? WHERE node_id=?')
    .run(Math.min(1e8, Math.max(0, Math.floor(Number(position)))), id);
}

export function clearBuriedOnGrade(repository: Repository, nodeId: string, now: number): void {
  const tagsBefore = readSchedule(repository, nodeId)!;
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(nodeId);
  repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(nodeId);
  repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(nodeId);
  recordTagChange(repository, nodeId, now, tagsBefore, readSchedule(repository, nodeId)!);
}

export function undoPauseSchedule(
  repository: Repository,
  now: () => number,
  change: { id: string; before: Schedule; after: Schedule; eventId?: string },
): boolean {
  let stale = false;
  repository.transaction(() => {
    // 清除不可逆：只有产生于清除之后的暂停操作可以回退，旧请求不得把已清除的旧状态写回。
    assertScheduleUndo(repository, change.id, change.eventId, change.before, change.after);
    const current = readSchedule(repository, change.id);
    if (!current) return;
    if (sameSchedule(current, change.after)) {
      writeSchedule(repository, change.id, change.before);
      recordScheduleUndo(repository, change.id, now(), current, change.before, change.eventId);
      return;
    }
    stale = true;
    const at = now();
    repository.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(change.id);
    repository.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(change.id);
    const after = readSchedule(repository, change.id);
    if (current && after) recordStudyChange(repository, change.id, at, current, after);
  });
  return stale;
}

export function undoBurySchedule(
  repository: Repository,
  now: () => number,
  change: { id: string; before: Schedule; after: Schedule; eventId?: string },
  errorMessage: string,
): void {
  repository.transaction(() => {
    const current = readSchedule(repository, change.id);
    // 清除不可逆：只有产生于清除之后的搁置操作可以回退。
    assertScheduleUndo(repository, change.id, change.eventId, change.before, change.after);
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
    repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(change.id);
    repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(change.id);
    recordScheduleUndo(repository, change.id, now(), current, change.before, change.eventId);
  });
}

export function withOperationSnapshot(repository: Repository, nodeId: string, row: object): object {
  return {
    ...row,
    _leech: hasLeechTag(repository, nodeId),
    ...('interval_ms' in row ? { _pendingGrade: repository.getSetting('readingPendingGrade:' + nodeId) ?? null } : {}),
    _push: getRawReadingStateRow(repository, nodeId) ?? null,
  };
}

export function insertStudyOperation(repository: Repository, input: InsertStudyOperationInput): void {
  const afterSnapshot = {
    ...withOperationSnapshot(repository, input.nodeId, input.after),
    _localClear: localClearId(repository, input.nodeId),
  };
  repository
    .query(
      'INSERT INTO study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,?,?,?,?)',
    )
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

export function writeFsrsGradeResult(
  repository: Repository,
  input: WriteFsrsGradeInput,
): { reviewEnabled: number; leechEffect?: LeechEffectRecord; pauseChange?: PauseOriginChange } {
  repository
    .query(
      'UPDATE review_cards SET state=?,due_at=?,stage=?,day_learning=?,learning_step=?,revision=revision+1,algorithm_version=?,updated_at=? WHERE node_id=?',
    )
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
    repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'leech')").run(input.nodeId);
    if (input.profile.leechAction === 'suspend') {
      reviewEnabled = 0;
      repository.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(input.nodeId);
      repository
        .query(
          'UPDATE reading_state SET enabled=1,due_at=?,interval_ms=0,reps=0,last_read_at=NULL,revision=revision+1 WHERE node_id=?',
        )
        .run(input.pauseDueAt, input.nodeId);
      if (repository.ascendingTodoPriority) {
        const key = 'todoOrigin:' + input.nodeId;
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
  repository
    .query(
      'INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details) VALUES(?,?,?,?,?,?,?,?)',
    )
    .run(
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
        decisionEnrollmentId: decisionEnrollmentId(
          repository,
          input.nodeId,
          input.beforeStateJson,
          observation?.previous,
        ),
        clearObservation: observation,
        leechEffect,
      }),
    );
  appendSyncOp(repository, 'review', input.eventId);
  return { reviewEnabled, leechEffect, pauseChange };
}
