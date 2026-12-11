/** 定位可撤销操作，并恢复排程及联动卡片状态。 */
import { t } from '../core/i18n';
import type { Repository } from '../data/database';
import { readSchedule, recordStudyChange } from '../sync/study-changes';
import { touchSyncOp } from '../sync/op-stream';

type Row = Record<string, unknown>;

export const againChildBatch = 'again-children:';

export function findUndoableOperation(repository: Repository, requestedId: string): Row | undefined {
  const find = repository.query(
    "SELECT * FROM study_operations WHERE event_id=? AND undone_at IS NULL AND kind IN ('fsrs','reading')",
  );
  let event = find.get(requestedId) as Row | undefined;
  if (event && String(event.session_id).startsWith(againChildBatch))
    event = find.get(String(event.session_id).slice(againChildBatch.length)) as Row | undefined;
  return event;
}

export function childOperations(repository: Repository, eventId: string): Row[] {
  return repository.query('SELECT * FROM study_operations WHERE session_id=?').all(againChildBatch + eventId) as Row[];
}

export function restoreOperation(repository: Repository, event: Row, now: number): void {
  const node = repository.getNode(String(event.node_id));
  if (!node) throw Error(t('这张卡片已删除。'));
  const fsrs = event.kind === 'fsrs';
  const table = fsrs ? 'review_cards' : 'reading_state';
  const before = JSON.parse(String(event.before_state)),
    after = JSON.parse(String(event.after_state));
  const current = repository.query(`SELECT * FROM ${table} WHERE node_id=?`).get(node.id);
  if (
    !current ||
    node.kind === 'folder' ||
    (fsrs && node.kind !== 'cloze') ||
    (!fsrs &&
      node.kind === 'cloze' &&
      repository.query('SELECT enabled FROM review_cards WHERE node_id=?').get(node.id)?.enabled)
  )
    throw Error(t('卡片类型或推送方式已改变，无法撤销此次复习。'));
  if (event.kind === 'fsrs' && after._push) {
    const push = repository.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id);

    if (!push || Object.keys(after._push).some(key => key !== 'revision' && push[key] !== after._push[key]))
      throw Error(t('推送状态之后已改变，无法撤销此次复习。'));
  }
  const keys =
    event.kind === 'fsrs'
      ? ['state', 'due_at', 'enabled', 'stage']
      : ['due_at', 'interval_ms', 'reps', 'last_read_at', 'enabled'];
  if (keys.some(key => current[key] !== after[key])) throw Error(t('这张卡片之后又修改了排程，无法撤销。'));
  const previousSchedule = readSchedule(repository, node.id)!;
  if (event.kind === 'fsrs' && before._leech !== undefined) {
    if (!before._leech) repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='leech'").run(node.id);
    if (before._push)
      repository
        .query(
          'UPDATE reading_state SET enabled=?,due_at=?,interval_ms=?,reps=?,last_read_at=?,revision=revision+1 WHERE node_id=?',
        )
        .run(
          before._push.enabled,
          before._push.due_at,
          before._push.interval_ms,
          before._push.reps,
          before._push.last_read_at,
          node.id,
        );
  }
  if (fsrs)
    repository
      .query(
        'UPDATE review_cards SET state=?,due_at=?,stage=?,enabled=?,day_learning=?,learning_step=?,algorithm_version=?,revision=revision+1,updated_at=? WHERE node_id=?',
      )
      .run(
        before.state,
        before.due_at,
        before.stage,
        before.enabled,
        Number(before.day_learning ?? 0),
        Number(before.learning_step ?? 0),
        before.algorithm_version,
        now,
        node.id,
      );
  else
    repository
      .query(
        'UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,revision=revision+1 WHERE node_id=?',
      )
      .run(before.due_at, before.interval_ms, before.reps, before.last_read_at, before.enabled, node.id);

  const buried = (before as any)._buried as Array<{ id: string; dueAt: number; buriedAt: number }> | undefined;
  if (fsrs && buried?.length)
    for (const entry of buried) {
      const row = repository.query('SELECT due_at FROM review_cards WHERE node_id=?').get(entry.id);
      if (!row || Number(row.due_at) !== entry.buriedAt) continue;
      const previousSchedule = readSchedule(repository, entry.id);
      repository
        .query('UPDATE review_cards SET due_at=?,buried_until=0,revision=revision+1,updated_at=? WHERE node_id=?')
        .run(entry.dueAt, now, entry.id);
      repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(entry.id);
      const restored = readSchedule(repository, entry.id);
      if (previousSchedule && restored)
        recordStudyChange(repository, entry.id, now, previousSchedule, restored, {
          id: 'unbury-' + String(event.event_id) + '-' + entry.id,
          kind: 'fsrs',
          at: now,
        });
    }
  repository.query('UPDATE study_operations SET undone_at=? WHERE event_id=?').run(now, String(event.event_id));
  const undoneLog = repository
    .query(`UPDATE ${fsrs ? 'review_log' : 'reading_log'} SET undone_at=? WHERE event_id=?`)
    .run(now, String(event.event_id)).changes;
  if (undoneLog) touchSyncOp(repository, fsrs ? 'review' : 'reading', String(event.event_id));
  recordStudyChange(repository, node.id, now, previousSchedule, readSchedule(repository, node.id)!, {
    id: String(event.event_id),
    kind: fsrs ? 'fsrs' : 'reading',
    at: now,
  });
}
