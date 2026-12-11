/** 提交阅读动作的状态、阅读日志和标签变化。 */
import type { Material } from '../core/model';
import { t } from '../core/i18n';
import { readSchedule, recordTagChange } from '../sync/study-changes';
import { pushSchedule, type PushContext } from './push';
import { appendSyncOp } from '../sync/op-stream';

type Row = Record<string, unknown>;
export type ReadingAction = 'read' | 'later' | 'soon' | 'dismiss';

export interface ReadingActionInput {
  node: Material;

  before: Row;
  action: ReadingAction;
  eventId: string;
  now: number;
}

export function applyReadingAction(context: PushContext, input: ReadingActionInput): void {
  const { node, before, action, eventId, now } = input;
  if (!['read', 'later', 'soon', 'dismiss'].includes(action)) throw Error(t('阅读操作无效。'));
  if (action === 'soon') return;
  const repository = context.repository;
  const schedule =
    action === 'dismiss'
      ? { dueAt: Number(before.due_at), interval: Number(before.interval_ms), reps: Number(before.reps) }
      : pushSchedule(context, node.id, before, action, now);
  repository
    .query(
      'UPDATE reading_state SET due_at=?,interval_ms=?,reps=?,last_read_at=?,enabled=?,revision=revision+1 WHERE node_id=?',
    )
    .run(schedule.dueAt, schedule.interval, schedule.reps, now, action === 'dismiss' ? 0 : 1, node.id);
  const after = repository.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id) as Row | undefined;
  repository
    .query('INSERT INTO reading_log(event_id,node_id,reviewed_at,action,before_state,after_state) VALUES(?,?,?,?,?,?)')
    .run(eventId, node.id, now, action, JSON.stringify(before), JSON.stringify(after));
  appendSyncOp(repository, 'reading', eventId);
  const tagsBefore = readSchedule(repository, node.id)!;
  repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(node.id);

  repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(node.id);
  repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(node.id);
  recordTagChange(repository, node.id, now, tagsBefore, readSchedule(repository, node.id)!);
}

export function setReadingPosition(repository: PushContext['repository'], id: string, position: number): void {
  if (!Number.isFinite(position) || position < 0) throw Error(t('阅读位置无效。'));
  if (
    !repository
      .query('UPDATE reading_state SET reading_position=?,revision=revision+1 WHERE node_id=?')
      .run(Math.min(100000000, Math.floor(position)), id).changes
  )
    throw Error(t('卡片不存在。'));
}
