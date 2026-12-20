/** 会话排程依赖和优先度变更的原子写入。 */
import { randomUUID } from 'node:crypto';
import { applyReadingAction, type ReadingActionContext, type ReadingActionInput } from '../actions';
import { t } from '../../core/i18n';
import type { PriorityEvent } from '../../core/model';
import type { PushContext } from '../push';
import { changeTodoPriority } from '../schedule';
import type { ReadingSessionPort, ReadingSessionState, ReadingRow } from './types';

export function sessionPushContext(env: ReadingSessionPort): PushContext {
  return { repository: env.store.repository, settings: env.settings() };
}

function readingActionContext(env: ReadingSessionPort): ReadingActionContext {
  const { store } = env;
  return {
    repository: store.repository,
    settings: env.settings(),
    sync: {
      appendReadingOp: event => store.appendReadingOp(event),
      readSchedule: id => store.readSchedule(id),
      recordTagChange: (id, at, before, after) => store.recordTagChange(id, at, before, after),
    },
  };
}
// 旧版在调整当前卡优先度后推进，V48 仅清空候选，保留手中卡。
export function reorderQueue(env: ReadingSessionPort, session: ReadingSessionState | null, id: string | null) {
  env.queue.invalidate();
  if (!session) return false;
  session.queue = [];
  if (!id || env.store.repository.ascendingTodoPriority) return false;
  session.queue = env.queue.candidates(session.folderId);
  if (session.queue[0] === id && session.queue.length > 1)
    [session.queue[0], session.queue[1]] = [session.queue[1], session.queue[0]];
  return true;
}

export function savePriority(
  env: ReadingSessionPort,
  id: string,
  priority: number | null,
  position?: number,
  event?: PriorityEvent,
) {
  const { store } = env;
  store.repository.transaction(() => {
    const current = store.repository.reading.getNodeParentPriority(id);
    if (!current) throw Error(t('项目已删除。'));
    const now = env.now();
    if (event && (event.expected !== current.priority || !event.eventId || (event.undo && position !== undefined)))
      throw Error(t('卡片的排程已变化，无法撤销。'));
    if (current.priority === priority) {
      if (event?.undo) throw Error(t('卡片的排程已变化，无法撤销。'));
      return;
    }
    const eventId = event?.eventId ?? randomUUID();
    const undo = event?.undo === true;
    store.repository.reading.recordPriorityChange(id, current.priority, priority, now, eventId, undo);
    if (store.repository.ascendingTodoPriority) store.recordPriorityHistory(id, now, eventId, undo);
    if (store.repository.ascendingTodoPriority)
      changeTodoPriority(
        { repository: store.repository, settings: env.settings() },
        id,
        store.getRawReadingStateRow(id),
        priority ?? 0,
        now,
      );
    if (!store.updateNodePriority(id, priority)) throw Error(t('项目已删除。'));
    if (position !== undefined) store.updateReadingPosition(id, position);
  });
}

// 两个入口共用同一排程、日志与撤销快照，由调用者持有事务。
export function writeReadingAction(
  env: ReadingSessionPort,
  input: ReadingActionInput & { before: ReadingRow; sessionId: string; position?: number },
): ReadingRow {
  const { node, before, eventId, sessionId, now, position } = input;
  if (position !== undefined) env.store.updateReadingPosition(node.id, position);
  const snapshot = env.store.withOperationSnapshot(node.id, before);
  applyReadingAction(readingActionContext(env), input);
  if (input.action === 'later') {
    const effect = env.store.applyLaterRule(node.id, now);
    if (effect) Object.assign(snapshot, { _later: effect });
  }
  const after = env.store.getRawReadingStateRow(node.id)!;
  if (input.action !== 'soon')
    env.store.insertStudyOperation({
      nodeId: node.id,
      eventId,
      sessionId,
      kind: 'reading',
      now,
      before: snapshot,
      after,
    });
  return after;
}

export function gradeFromTree(
  env: ReadingSessionPort,
  input: { id: string; action: 'read' | 'later' | 'dismiss'; position?: number },
): string {
  const { id, action, position } = input;
  const { store } = env;
  const eventId = randomUUID();
  store.repository.transaction(() => {
    const node = store.repository.getNode(id);
    const before = store.getRawReadingStateRow(id);
    if (
      !node ||
      node.kind === 'folder' ||
      !store.isNodePushReady(id) ||
      !before?.enabled ||
      store.isReviewCardEnabled(id) ||
      before.buried_until > env.now() ||
      store.readSchedule(id)?.hold
    )
      throw Error(t('复习状态已改变，请刷新。'));
    if (!['read', 'later', 'dismiss'].includes(action) || (node.kind === 'cloze' && action === 'dismiss'))
      throw Error(t('阅读操作无效。'));
    writeReadingAction(env, {
      node,
      before,
      action,
      position,
      eventId,
      now: env.now(),
      source: 'tree',
      sessionId: 'tree-reading:' + eventId,
    });
  });
  return eventId;
}
