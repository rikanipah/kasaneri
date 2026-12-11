/** 提交阅读动作的状态、阅读日志和标签变化。 */
import type { Material } from '../core/model';
import { t } from '../core/i18n';
import { pushSchedule, type PushContext } from './push';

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
  const after = repository.reading.applyReadingProgress({
    nodeId: node.id,
    dueAt: schedule.dueAt,
    interval: schedule.interval,
    reps: schedule.reps,
    now,
    enabled: action === 'dismiss' ? 0 : 1,
  });
  repository.reading.insertReadingLog({
    eventId,
    nodeId: node.id,
    now,
    action,
    beforeJson: JSON.stringify(before),
    afterJson: JSON.stringify(after),
  });
  context.sync?.appendReadingOp(eventId);
  const tagsBefore = context.sync?.readSchedule(node.id) ?? null;
  repository.reading.clearBuriedState(node.id);
  const tagsAfter = context.sync?.readSchedule(node.id) ?? null;
  if (tagsBefore && tagsAfter) context.sync?.recordTagChange(node.id, now, tagsBefore, tagsAfter);
}

export function setReadingPosition(repository: PushContext['repository'], id: string, position: number): void {
  if (!Number.isFinite(position) || position < 0) throw Error(t('阅读位置无效。'));
  if (!repository.reading.updateReadingPosition(id, Math.min(100000000, Math.floor(position))))
    throw Error(t('卡片不存在。'));
}
