/** 仅恢复本次复习或待办操作涉及的状态、标记和日志。事务由撤销入口组织。 */
import type { StatementSync } from 'node:sqlite';
import type { UndoOperationSnapshot } from './sql-rows';

type Writer<Sql extends string> = { readonly query: (sql: Sql) => Pick<StatementSync, 'run'> };
export function restoreOperationRows(
  repository: Writer<
    | "DELETE FROM node_tags WHERE node_id=? AND tag='leech'"
    | 'UPDATE reading_state SET enabled=?,due_at=?,interval_ms=?,reps=?,last_read_at=?,revision=revision+1 WHERE node_id=?'
    | 'UPDATE review_cards SET state=?,due_at=?,stage=?,enabled=?,day_learning=?,learning_step=?,algorithm_version=?,revision=revision+1,updated_at=? WHERE node_id=?'
    | 'UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,revision=revision+1 WHERE node_id=?'
    | 'UPDATE study_operations SET undone_at=? WHERE event_id=?'
    | `UPDATE ${'review_log' | 'reading_log'} SET undone_at=? WHERE event_id=?`
  > & {
    query(sql: 'DELETE FROM settings WHERE key=?'): { run(key: `todoOrigin:${string}`): unknown };
    setSetting(key: `todoOrigin:${string}` | `readingPendingGrade:${string}`, value: unknown): void;
  },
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
      const key = `todoOrigin:${nodeId}` as const;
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
    if (before._pendingGrade) repository.setSetting(`readingPendingGrade:${nodeId}`, before._pendingGrade);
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

export function unburyReviewCardKeepDueOnUndo(
  repository: Writer<
    | 'UPDATE review_cards SET buried_until=0,revision=revision+1,updated_at=? WHERE node_id=?'
    | 'UPDATE reading_state SET buried_until=0,revision=revision+1 WHERE node_id=?'
    | "DELETE FROM node_tags WHERE node_id=? AND tag='buried'"
  >,
  id: string,
  now: number,
): void {
  repository
    .query('UPDATE review_cards SET buried_until=0,revision=revision+1,updated_at=? WHERE node_id=?')
    .run(now, id);
  repository.query('UPDATE reading_state SET buried_until=0,revision=revision+1 WHERE node_id=?').run(id);
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
}

export function unburyReviewCardOnUndo(
  repository: Writer<
    | 'UPDATE review_cards SET due_at=?,buried_until=0,revision=revision+1,updated_at=? WHERE node_id=?'
    | "DELETE FROM node_tags WHERE node_id=? AND tag='buried'"
  >,
  id: string,
  dueAt: number,
  now: number,
): void {
  repository
    .query('UPDATE review_cards SET due_at=?,buried_until=0,revision=revision+1,updated_at=? WHERE node_id=?')
    .run(dueAt, now, id);
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
}

export function pauseReviewAndEnableReading(
  repository: Writer<
    | 'UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?'
    | 'UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?'
  >,
  id: string,
): void {
  repository.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
  repository.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(id);
}
