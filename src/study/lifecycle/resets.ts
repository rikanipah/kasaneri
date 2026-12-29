/** 分别处理复习重置、待办重置与不可逆的算法历史清除。 */
import { resetDefaults, type ResetDefaults } from './todo-defaults';
import { randomUUID } from 'node:crypto';
import { assertHoldBatchAllowed } from '../../core/hold-guard';
import { captureClearMarker, persistClearMarker, type ClearMarker } from '../clear-exchange';
import { todoOrigin } from '../../core/todo-cycle';
import { t } from '../../core/i18n';
import {
  clearTodoExtras,
  readSchedule,
  recordClearChange,
  recordStudyChange,
  takeTodoSnapshot,
  writeSchedule,
  type Schedule,
} from '../../sync/op-reducers';
import { clearCardStudyHistory, resetNodePriorityToDefault } from '../store';
import { newReadingDueAt, registerStudyCard } from './enrollment';
import type { LifecycleEnv } from './env';

function requireStudyCard(ctx: LifecycleEnv, id: string) {
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  return node;
}

function requireClozeCard(ctx: LifecycleEnv, id: string) {
  const node = requireStudyCard(ctx, id);
  if (node.kind !== 'cloze') throw Error(t('请选择检测卡。'));
  return node;
}

/** 留存判断中的卡片不提供重置/清除：入口保持禁用，后端同样拒绝。 */
function assertNotHeld(before: Schedule): void {
  if (before.hold) throw Error(t('处于留存判断的卡片不提供此操作。'));
}

/** 只重新初始化 FSRS：stage / due / state / algorithm_version 归零，其余身份与开关原样保留。 */
function freshReview(ctx: LifecycleEnv, id: string, now: number, enabled: number): NonNullable<Schedule['review']> {
  const deckId = ctx.store.getReviewDeckId(id),
    profile = ctx.pool.getProfiles().resolve(deckId);
  const card = { ...ctx.pool.schedulerForDeck(deckId).newCard({ now: new Date(now) }), cardId: id };
  return {
    enabled,
    stage: 0,
    due_at: now,
    state: JSON.stringify(card),
    algorithm_version: 'ts-fsrs/6.0.0:' + profile.fsrsVersion,
  };
}

function emitQueueChanged(ctx: LifecycleEnv): void {
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
}

/** 独立重置复习：只初始化 FSRS，保留身份、牌组、优先度、待办开关与全部历史。 */
export function resetCardMemory(ctx: LifecycleEnv, id: string) {
  requireClozeCard(ctx, id);
  const result = ctx.store.repository.transaction(() => {
    registerStudyCard(ctx, id);
    const before = readSchedule(ctx.store.repository, id)!;
    assertNotHeld(before);
    const now = ctx.now();
    const after: Schedule = { ...before, review: freshReview(ctx, id, now, before.review?.enabled ?? 1) };
    writeSchedule(ctx.store.repository, id, after);
    const written = readSchedule(ctx.store.repository, id)!;
    const eventId = recordStudyChange(ctx.store.repository, id, now, before, written, undefined, {
      category: 'operation',
      operation: 'reset-review-data',
    });
    return { id, before, after: written, eventId: eventId ?? undefined };
  });
  emitQueueChanged(ctx);
  return result;
}

/** 独立重置待办：待办按新卡重排并解除完成状态，保留优先度、待办历史与复习状态；仍在复习的检测卡不自动推待办。 */
function resetTodoInTransaction(
  ctx: LifecycleEnv,
  id: string,
  now: number,
  defaults: ResetDefaults,
  batch?: { id: string; size: number },
) {
  requireStudyCard(ctx, id);
  registerStudyCard(ctx, id, undefined, defaults);
  const todoBefore = takeTodoSnapshot(ctx.store.repository, id);
  const before = readSchedule(ctx.store.repository, id)!;
  assertNotHeld(before);
  const after: Schedule = { ...before, reading: before.review?.enabled === 1 ? defaults.reviewing : defaults.reading };
  writeSchedule(ctx.store.repository, id, after);
  clearTodoExtras(ctx.store.repository, id);
  if (ctx.store.repository.ascendingTodoPriority) {
    const prior = ctx.store.repository.getSetting('todoOrigin:' + id) as { paused?: boolean } | null;
    ctx.store.repository.setSetting('todoOrigin:' + id, prior?.paused ? defaults.pausedOrigin : defaults.origin);
  }
  const written = readSchedule(ctx.store.repository, id)!;
  const eventId = recordStudyChange(
    ctx.store.repository,
    id,
    now,
    before,
    written,
    undefined,
    {
      category: 'operation',
      operation: 'reset-todo',
      groupId: batch?.id,
    },
    { batch, todoBefore },
  );
  return { id, before, after: written, eventId: eventId ?? undefined };
}

export function resetCardTodo(ctx: LifecycleEnv, id: string) {
  const now = ctx.now();
  const result = ctx.store.repository.transaction(() => resetTodoInTransaction(ctx, id, now, resetDefaults(ctx, now)));
  emitQueueChanged(ctx);
  return result;
}

export function resetCardTodoBatch(ctx: LifecycleEnv, ids: string[], check?: (committing?: boolean) => void) {
  const unique = [...new Set(ids)];
  if (!unique.length) throw Error(t('无效请求。'));
  const result = ctx.store.repository.transaction(() => {
    const { cardIds, holdIds } = ctx.store.repository.directory.listActiveCardHoldState(unique);
    assertHoldBatchAllowed(cardIds, holdIds, 'resetTodo');
    if (cardIds.length !== unique.length) throw Error(t('卡片不存在。'));
    const batch = { id: randomUUID(), size: unique.length };
    const now = ctx.now();
    const defaults = resetDefaults(ctx, now);
    const changes = unique.map(id => {
      check?.();
      return resetTodoInTransaction(ctx, id, now, defaults, batch);
    });
    check?.(true);
    return changes;
  });
  emitQueueChanged(ctx);
  return result;
}

/** 清除算法数据：三类历史与 leech 标签清空、两套算法清零重初始化、优先度恢复默认值，只留一条无快照的清除记录。 */
export function clearCardMemoryHistory(ctx: LifecycleEnv, id: string, incoming?: ClearMarker) {
  requireStudyCard(ctx, id);
  const result = ctx.store.repository.transaction(() => {
    registerStudyCard(ctx, id);
    const before = readSchedule(ctx.store.repository, id)!;
    assertNotHeld(before);
    const now = incoming?.at ?? ctx.now();
    const reviewing = before.review?.enabled === 1;
    const configured = ctx.pool.getSettings().defaultPriority;
    const priority = incoming
      ? (incoming.resetPriority ?? 5)
      : ctx.store.repository.ascendingTodoPriority
        ? configured
        : Math.min(9, configured);
    const marker =
      incoming ??
      (ctx.store.repository.ascendingTodoPriority ? captureClearMarker(ctx.store.repository, id, now, priority) : null);
    clearCardStudyHistory(ctx.store.repository, id);
    const after: Schedule = {
      leech: false,
      hold: before.hold,
      buried: false,
      reading: {
        enabled: reviewing ? 0 : 1,
        due_at: newReadingDueAt(now, ctx.pool.getSettings()),
        interval_ms: 0,
        reps: 0,
        last_read_at: null,
      },
      review: before.review ? freshReview(ctx, id, now, reviewing ? 1 : 0) : null,
    };
    writeSchedule(ctx.store.repository, id, after);
    // 清除与独立重置待办不同，暂停检测卡恢复普通新卡的排序身份。
    if (ctx.store.repository.ascendingTodoPriority)
      ctx.store.repository.setSetting('todoOrigin:' + id, todoOrigin(ctx.pool.getSettings()));
    resetNodePriorityToDefault(ctx.store.repository, id, priority);
    if (marker) persistClearMarker(ctx.store.repository, marker);
    else recordClearChange(ctx.store.repository, id, now);
    return { id };
  });
  emitQueueChanged(ctx);
  return result;
}
