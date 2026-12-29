/** 会话排程依赖和优先度变更的原子写入。 */
import { randomUUID } from 'node:crypto';
import { applyReadingAction, type ReadingActionContext, type ReadingActionInput } from '../actions';
import { t } from '../../core/i18n';
import { isReviewDeckId, type Material, type PriorityEvent, type StudyItem } from '../../core/model';
import { dayStartMs, studyDayInterval } from '../../core/study-day';
import { pushPriority, pushSchedule, type PushContext } from '../push';
import { changeTodoPriority } from '../schedule';
import type { ReadingSessionPort, ReadingSessionState, ReadingRow } from './types';

export function sessionPushContext(env: ReadingSessionPort): PushContext {
  return { repository: env.store.repository, settings: env.settings() };
}

/** 构造待办阅读当前卡快照项（含读完/稍后排程预览）。 */
export function buildReadingItem(
  env: ReadingSessionPort,
  session: ReadingSessionState,
  node: Material,
  row: ReadingRow,
  now: number,
): StudyItem {
  const pushCtx = sessionPushContext(env);
  const readPreview = pushSchedule(pushCtx, node.id, row, 'read', now);
  const laterPreview = pushSchedule(pushCtx, node.id, row, 'later', now);
  const dismissed = !row.enabled && env.store.isReadingDismissed(node.id);
  return {
    id: node.id,
    token: session.token,
    kind: 'reading',
    isTest: node.kind === 'cloze',
    ...(dismissed ? { dismissed: true } : {}),
    title: node.title,
    state: row.reps === 0 ? 'new' : 'review',
    ...(pushCtx.repository.ascendingTodoPriority ? { ascendingTodoPriority: true } : {}),
    priority: pushPriority(pushCtx, node.id),
    revision: Number(row.revision),
    preview: [],
    pushPreview: {
      read: readPreview.dueAt,
      later: laterPreview.dueAt,
      readDays:
        env.store.repository.ascendingTodoPriority || readPreview.interval >= 86400000
          ? studyDayInterval(now, readPreview.dueAt, env.settings().dayStartHour)
          : undefined,
      laterDays: studyDayInterval(now, laterPreview.dueAt, env.settings().dayStartHour),
    },
  };
}

/** 节点类型与所属牌组是否落在当前待办会话范围内。 */
export function matchesSessionMode(env: ReadingSessionPort, node: Material, session: ReadingSessionState): boolean {
  if (node.kind === 'folder' || (node.kind === 'cloze' && env.store.isReviewCardEnabled(node.id))) return false;
  if (!session.folderId) return true;
  return env.folders.inSubtree(node.folderId, session.folderId);
}

/** 纯资格基线：卡存在、属于当前会话范围、待办已启用且未处于搁置期。 */
export function isCardActiveInSession(
  env: ReadingSessionPort,
  session: ReadingSessionState,
  node: Material | null | undefined,
  row: ReadingRow | null | undefined,
  now: number,
): node is Material {
  return Boolean(
    node && row?.enabled && matchesSessionMode(env, node, session) && Number(row.buried_until || 0) <= now,
  );
}

/** 标准推送资格（next 与 unqueue 共用）：满足基础活跃态、已到期且当日额度未耗尽。 */
export function isPushCandidateReady(
  env: ReadingSessionPort,
  session: ReadingSessionState,
  node: Material | null | undefined,
  row: ReadingRow | null | undefined,
  now: number,
): node is Material {
  if (!isCardActiveInSession(env, session, node, row, now) || !row) return false;
  const dueAt = Number(row.due_at);
  return dueAt <= now && env.queue.hasReadingQuota(session, node.folderId, dueAt);
}

/** 推送外多选主动评价资格：忽略到期日与每日配额，仅要求卡片处于可待办评价状态。 */
export function isSelectionCandidateReady(
  env: ReadingSessionPort,
  session: ReadingSessionState,
  node: Material | null | undefined,
  row: ReadingRow | null | undefined,
  now: number,
): node is Material {
  if (!isCardActiveInSession(env, session, node, row, now) || !row) return false;
  return env.store.isNodePushReady(node.id) && !env.store.readSchedule(node.id)?.hold;
}

/** 从多选卡片 ID 中去重并筛选出当前可参与待办评价的卡片顺序列表。 */
export function collectEligibleSelectedIds(
  env: ReadingSessionPort,
  session: ReadingSessionState,
  cardIds: readonly string[],
  now: number,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of cardIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const node = env.store.repository.getNode(id);
    if (!node || node.kind === 'folder') continue;
    env.lifecycle.register(id);
    const row = env.store.getRawReadingStateRow(id);
    if (isSelectionCandidateReady(env, session, node, row, now)) out.push(id);
  }
  return out;
}

/** 多选主动评价临时队列出卡：先按原选顺序耗尽常规队列，再按 FIFO 依次取已置尾卡片。 */
export function nextSelectionCandidate(
  env: ReadingSessionPort,
  session: ReadingSessionState,
  now: number,
): string | null {
  const allowed = new Set(session.selectedIds || []);
  while (session.queue.length) {
    const id = session.queue.shift()!;
    if (!allowed.has(id) || session.deferred.has(id)) continue;
    const node = env.store.repository.getNode(id);
    const row = node ? env.store.getRawReadingStateRow(id) : null;
    if (isSelectionCandidateReady(env, session, node, row, now)) return id;
  }
  while (session.deferred.size) {
    const id = session.deferred.values().next().value as string;
    session.deferred.delete(id);
    if (!allowed.has(id)) continue;
    const node = env.store.repository.getNode(id);
    const row = node ? env.store.getRawReadingStateRow(id) : null;
    if (isSelectionCandidateReady(env, session, node, row, now)) return id;
  }
  return null;
}

/** 初始化常规待办会话或推送外多选主动评价临时会话。 */
export function createReadingSession(
  env: ReadingSessionPort,
  folderId: string | null,
  cardIds?: readonly string[],
): ReadingSessionState {
  if (
    !cardIds?.length &&
    folderId !== null &&
    (typeof folderId !== 'string' || !env.folders.has(folderId) || isReviewDeckId(folderId))
  )
    throw Error(t('牌组不存在。'));
  const now = env.now();
  const session: ReadingSessionState = {
    id: randomUUID(),
    mode: 'reading',
    folderId: cardIds?.length ? null : folderId,
    queue: [],
    deferred: new Set(),
    current: null,
    source: cardIds?.length ? 'tree' : 'push',
    token: '',
    completed: 0,
    history: [],
    submitted: new Set(),
    shownAt: now,
    dayStart: dayStartMs(now, env.settings().dayStartHour),
  };
  if (cardIds?.length) {
    const eligible = collectEligibleSelectedIds(env, session, cardIds, now);
    if (!eligible.length) throw Error(t('所选卡片当前均不可待办评价。'));
    session.selectedIds = eligible;
    session.queue = [...eligible];
  }
  return session;
}

/** 统计多选主动评价临时队列中当前仍可评价的卡片数（可排除当前卡以判断置尾是否空转）。 */
export function countSelectionRemaining(
  env: ReadingSessionPort,
  session: ReadingSessionState,
  now: number,
  excludeId?: string,
): number {
  let count = 0;
  for (const id of session.selectedIds || []) {
    if (id === excludeId) continue;
    const node = env.store.repository.getNode(id);
    const row = node ? env.store.getRawReadingStateRow(id) : null;
    if (isSelectionCandidateReady(env, session, node, row, now)) count++;
  }
  return count;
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
    if (store.readSchedule(id)?.hold) throw Error(t('处于留存判断的卡片不提供此操作。'));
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
    const restore =
      !undo && store.repository.ascendingTodoPriority
        ? changeTodoPriority(
            { repository: store.repository, settings: env.settings() },
            id,
            store.getRawReadingStateRow(id),
            priority ?? 0,
            now,
          )
        : undefined;
    store.repository.reading.recordPriorityChange(id, current.priority, priority, now, eventId, undo, restore);
    if (store.repository.ascendingTodoPriority) store.recordPriorityHistory(id, now, eventId, undo);
    if (!store.updateNodePriority(id, priority)) throw Error(t('项目已删除。'));
    if (position !== undefined) store.updateReadingPosition(id, position);
  });
}

// 两个入口共用同一排程、日志与撤销快照，由调用者持有事务。
export function writeReadingAction(
  env: ReadingSessionPort,
  input: ReadingActionInput & {
    before: ReadingRow;
    sessionId: string;
    position?: number;
  },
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
  input: {
    id: string;
    action: 'read' | 'later' | 'dismiss';
    position?: number;
  },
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
