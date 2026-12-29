/** 卡片学习登记、队列启停与批量恢复事务。 */
import { randomUUID } from 'node:crypto';
import { resetDefaults, type ResetDefaults } from './todo-defaults';
import { callRustDomain } from '../../core/rust-core';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import { offsetStudyDayStart } from '../../core/study-day';
import { todoOrigin } from '../../core/todo-cycle';
import {
  clearTodoExtras,
  latestZoneMembership,
  readSchedule,
  recordMemoryEvent,
  recordScheduleUndo,
  recordStudyChange,
  rememberTodoStart,
  type Schedule,
  sameScheduleStrict,
  scheduleUndoStatus,
  takeTodoSnapshot,
  writeSchedule,
} from '../../sync/op-reducers';
import {
  clearCardBuriedUntil,
  disableReadingState,
  getActiveNodeKind,
  hasActiveReviewDeck,
  hasHoldTag,
  hasReviewCardRow,
  insertReadingStateIfMissing,
  insertReviewCardIfMissing,
  isReviewCardEnabledFlag,
  markClozeStudyEnabled,
  resetReadingStateForPause,
  resetReviewCardToNew,
  setScheduleTableEnabled,
  updateReviewDeckIfChanged,
} from '../store';
import type { LifecycleEnv } from './env';

export type EnrollmentPreview = {
  total: number;
  direct: number;
  needChoice: number;
  choiceIds: string[];
};
export type EnrollmentMemoryMode = 'preserve' | 'new';

export function newReadingDueAt(now: number, settings: { newCardWaitDays?: number; dayStartHour: number }): number {
  const waitDays = Math.max(0, Math.round(Number(settings.newCardWaitDays) || 0));
  return offsetStudyDayStart(now, settings.dayStartHour, waitDays);
}

function hasContinuableMemory(stateJson: unknown): boolean {
  try {
    const state = JSON.parse(String(stateJson ?? '{}')) as {
      lastReviewAt?: unknown;
      reps?: unknown;
      stability?: unknown;
    } | null;
    if (!state || typeof state !== 'object') return false;
    return state.lastReviewAt != null || Number(state.reps) > 0 || Number(state.stability) > 0;
  } catch {
    return false;
  }
}

/** 全局去重后按输入顺序分批，限制单次跨桥数据量而不限制用户选择数量。 */
export function previewEnrollment(ctx: LifecycleEnv, ids: string[]): EnrollmentPreview {
  const unique = [...new Set(ids)];
  const choiceIds: string[] = [];
  for (let start = 0; start < unique.length; start += 4096) {
    choiceIds.push(...previewBatch(ctx, unique.slice(start, start + 4096)).choiceIds);
  }
  return { total: unique.length, direct: unique.length - choiceIds.length, needChoice: choiceIds.length, choiceIds };
}

function enrollmentCards(ctx: LifecycleEnv, unique: string[]) {
  const repo = ctx.store.repository;
  const cards: Record<string, object> = Object.create(null);
  for (const id of unique) {
    const kind = getActiveNodeKind(repo, id);
    if (!kind || kind === 'folder') throw Error(t('卡片不存在。'));
    const review = ctx.store.getRawReviewCardRow(id);
    const reading = ctx.store.getRawReadingStateRow(id);
    cards[id] = {
      kind,
      held: hasHoldTag(repo, id),
      dismissed: ctx.store.isReadingDismissed(id),
      review: review ? { enabled: review.enabled, state: review.state } : undefined,
      reading: reading ? { enabled: reading.enabled } : undefined,
    };
  }
  return cards;
}

function previewBatch(ctx: LifecycleEnv, ids: string[]): EnrollmentPreview {
  return callRustDomain<EnrollmentPreview>('lifecyclePlan', {
    op: 'previewEnrollment',
    ids,
    cards: enrollmentCards(ctx, ids),
  });
}

export function registerStudyCard(
  ctx: LifecycleEnv,
  id: string,
  reviewDeckId?: string,
  defaults?: { reading: { due_at: number }; origin: ReturnType<typeof todoOrigin> },
): void {
  const kind = getActiveNodeKind(ctx.store.repository, id);
  if (!kind || kind === 'folder') return;
  const now = ctx.now();
  if (kind === 'cloze') {
    if (reviewDeckId !== undefined && !hasActiveReviewDeck(ctx.store.repository, reviewDeckId)) {
      throw Error(t('目标位置不存在。'));
    }
    const membership =
      reviewDeckId === undefined && !hasReviewCardRow(ctx.store.repository, id)
        ? latestZoneMembership(ctx.store.repository, 'review_deck_card', id)
        : null;
    const insert = (deckId: string) => {
      const card = { ...ctx.pool.schedulerForDeck(deckId).newCard({ now: new Date(now) }), cardId: id };
      const version = ctx.pool.getProfiles().resolve(deckId).fsrsVersion;
      return insertReviewCardIfMissing(
        ctx.store.repository,
        id,
        'ts-fsrs/6.0.0:' + (version || 'FSRS-6'),
        JSON.stringify(card),
        now,
        deckId,
      );
    };
    if (reviewDeckId === undefined) insert(membership?.containerId ?? DEFAULT_REVIEW_DECK_ID);
    else
      ctx.store.repository.transaction(() => {
        const inserted = insert(reviewDeckId);
        const updated = updateReviewDeckIfChanged(ctx.store.repository, id, reviewDeckId);
        if (inserted || updated)
          recordMemoryEvent(
            ctx.store.repository,
            {
              scope: 'review_deck_card',
              a: id,
              b: '__membership__',
              state: 'on',
              payload: { containerId: reviewDeckId },
            },
            now,
          );
      });
  }
  const active = kind === 'cloze' && isReviewCardEnabledFlag(ctx.store.repository, id);
  const settings = ctx.pool.getSettings();
  const dueAt = settings.newCardWaitDays > 0 ? (defaults?.reading.due_at ?? newReadingDueAt(now, settings)) : now;
  if (insertReadingStateIfMissing(ctx.store.repository, id, dueAt, active ? 0 : 1))
    rememberTodoStart(ctx.store.repository, id, dueAt, defaults?.origin ?? todoOrigin(settings));
  ctx.cacheHub.invalidate();
}

export function setCardEnabled(
  ctx: LifecycleEnv,
  id: string,
  enabled: boolean,
  memoryMode: EnrollmentMemoryMode = 'preserve',
  batch?: { id: string; size: number },
  plan?: { now: number; defaults: ResetDefaults; learned: Set<string> },
) {
  if (memoryMode !== 'preserve' && memoryMode !== 'new') throw Error(t('复习模式无效。'));
  if (memoryMode === 'new' && !enabled) throw Error(t('复习模式无效。'));
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  if (memoryMode === 'new' && node.kind !== 'cloze') throw Error(t('复习模式无效。'));
  if (hasHoldTag(ctx.store.repository, id)) {
    throw Error(t('已加入留存判定：先放进暂存点，之后可在浏览卡片里取消或删除。'));
  }
  registerStudyCard(ctx, id, undefined, plan?.defaults);
  const table = node.kind === 'cloze' ? 'review_cards' : 'reading_state';
  const change = ctx.store.repository.transaction(() => {
    const before = readSchedule(ctx.store.repository, id)!;
    if ((node.kind === 'cloze' ? before.review?.enabled : before.reading.enabled) === Number(enabled)) return null;
    const now = plan?.now ?? ctx.now();
    const todoBefore = node.kind === 'cloze' ? takeTodoSnapshot(ctx.store.repository, id) : undefined;
    if (todoBefore) clearTodoExtras(ctx.store.repository, id);
    setScheduleTableEnabled(ctx.store.repository, table, id, enabled);
    if (node.kind === 'cloze') {
      if (enabled) {
        disableReadingState(ctx.store.repository, id);
        markClozeStudyEnabled(ctx.store.repository, id);
      } else {
        resetReadingStateForPause(
          ctx.store.repository,
          id,
          plan?.defaults.reading.due_at ?? newReadingDueAt(now, ctx.pool.getSettings()),
        );
        if (ctx.store.repository.ascendingTodoPriority)
          ctx.store.repository.setSetting(
            'todoOrigin:' + id,
            plan?.defaults.pausedOrigin ?? todoOrigin(ctx.pool.getSettings(), true),
          );
      }
    }
    const learned = plan ? plan.learned.has(id) : hasContinuableMemory(before.review?.state);
    let eventId: string | null;
    const groupId = batch?.id ?? (enabled ? randomUUID() : undefined);
    if (node.kind === 'cloze' && enabled && before.review?.enabled === 0 && (!learned || memoryMode === 'new')) {
      const deckId = ctx.store.getReviewDeckId(id);
      const profile = ctx.pool.getProfiles().resolve(deckId);
      const card = { ...ctx.pool.schedulerForDeck(deckId).newCard({ now: new Date(now) }), cardId: id };
      resetReviewCardToNew(
        ctx.store.repository,
        id,
        JSON.stringify(card),
        now,
        'ts-fsrs/6.0.0:' + (profile.fsrsVersion || 'FSRS-6'),
      );
    }
    const after = readSchedule(ctx.store.repository, id)!;
    if (node.kind === 'cloze') {
      if (enabled) {
        const resetChosen = Boolean(learned && memoryMode === 'new');
        if (resetChosen)
          recordStudyChange(
            ctx.store.repository,
            id,
            now,
            before,
            after,
            undefined,
            {
              category: 'operation',
              operation: 'reset-review-data',
              groupId,
            },
            { batch },
          );
        eventId = recordStudyChange(
          ctx.store.repository,
          id,
          now,
          before,
          after,
          undefined,
          {
            category: 'review',
            operation: 'enroll-review',
            ...(resetChosen ? { reset: true } : {}),
            groupId,
          },
          { batch, todoBefore },
        );
      } else {
        eventId = recordStudyChange(
          ctx.store.repository,
          id,
          now,
          before,
          after,
          undefined,
          {
            category: 'review',
            operation: 'pause-todo',
            groupId,
          },
          { batch, todoBefore },
        );
      }
    } else eventId = recordStudyChange(ctx.store.repository, id, now, before, after, undefined, { groupId }, { batch });
    return { id, before, after, eventId: eventId ?? undefined };
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
  return change;
}

export function setCardEnabledBatch(
  ctx: LifecycleEnv,
  ids: string[],
  enabled: boolean,
  decisions?: Record<string, EnrollmentMemoryMode>,
  check?: (committing?: boolean) => void,
) {
  if (decisions !== undefined && (!decisions || typeof decisions !== 'object' || Array.isArray(decisions)))
    throw Error(t('复习模式无效。'));
  return ctx.store.repository.transaction(() => {
    const unique = [...new Set(ids)];
    const now = ctx.now();
    const plan = { now, defaults: resetDefaults(ctx, now), learned: new Set<string>() };
    let size = 0;
    for (let start = 0; start < unique.length; start += 4096) {
      check?.();
      const ids = unique.slice(start, start + 4096);
      const result = callRustDomain<{ size: number; learnedIds: string[] }>('lifecyclePlan', {
        op: 'setEnabledBatch',
        compact: true,
        enabled,
        ids,
        cards: enrollmentCards(ctx, ids),
        decisions:
          decisions && Object.fromEntries(ids.filter(id => decisions[id] !== undefined).map(id => [id, decisions[id]])),
      });
      size += result.size;
      for (const id of result.learnedIds) plan.learned.add(id);
    }
    const batch = { id: randomUUID(), size };
    const changes = unique.flatMap(id => {
      check?.();
      const decision = enabled ? decisions?.[id] : undefined;
      return setCardEnabled(ctx, id, enabled, decision ?? 'preserve', batch, plan) ?? [];
    });
    if (changes.length !== size) throw Error(t('卡片状态已变化，请重新确认。'));
    check?.(true);
    return changes;
  });
}

export function setCardPushEnabled(ctx: LifecycleEnv, id: string, enabled: boolean): void {
  if (ctx.store.repository.ascendingTodoPriority) throw Error(t('无效请求。'));
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  if (hasHoldTag(ctx.store.repository, id)) {
    throw Error(t('已加入留存判定：先放进暂存点，之后可在浏览卡片里取消或删除。'));
  }
  if (node.kind === 'cloze' && isReviewCardEnabledFlag(ctx.store.repository, id)) {
    throw Error(t('请先暂停复习，再调整推送。'));
  }
  ctx.store.repository.transaction(() => {
    const before = readSchedule(ctx.store.repository, id)!;
    if (before.reading.enabled === Number(enabled)) return;
    setScheduleTableEnabled(ctx.store.repository, 'reading_state', id, enabled);
    recordStudyChange(ctx.store.repository, id, ctx.now(), before, readSchedule(ctx.store.repository, id)!);
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
}

/** 批量冲突错误：附带准确冲突张数，调用方不得以「首个冲突即回滚」掩盖数量。 */
export function batchConflictError(message: string, conflictCount: number): Error & { conflictCount: number } {
  const error = Error(message) as Error & { conflictCount: number };
  error.conflictCount = conflictCount;
  return error;
}

export function restoreEnabledBatch(
  ctx: LifecycleEnv,
  changes: { id: string; before: Schedule; after: Schedule; eventId?: string }[],
  preserveBurial = false,
): void {
  const unique = new Map<string, (typeof changes)[number]>();
  const ambiguous = new Set<string>();
  for (const change of changes) {
    const prior = unique.get(change.id);
    if (!prior) unique.set(change.id, change);
    else if (
      prior.eventId !== change.eventId ||
      !sameScheduleStrict(prior.before, change.before) ||
      !sameScheduleStrict(prior.after, change.after)
    )
      ambiguous.add(change.id);
  }
  ctx.store.repository.transaction(() => {
    const priorities = new Map<string, number | null>();
    const batches = new Map<string, { size: number; count: number }>();
    let cleared = 0;
    let conflicts = 0;
    for (const { id, eventId, before, after } of unique.values()) {
      const status = scheduleUndoStatus(ctx.store.repository, id, eventId, before, after);
      if (status === 'cleared') cleared++;
      else if (status === 'conflict' || ambiguous.has(id)) conflicts++;
      else {
        if (status.priorPriority !== undefined) priorities.set(id, status.priorPriority);
        if (status.batch) {
          const { id: key, size } = status.batch;
          const group = batches.get(key) ?? { size, count: 0 };
          group.count++;
          batches.set(key, group);
        }
        const current = readSchedule(ctx.store.repository, id);
        if (!ctx.store.repository.getNode(id) || !current || !sameScheduleStrict(current, after)) conflicts++;
      }
    }
    if (cleared) {
      throw Object.assign(batchConflictError(t('卡片已清除算法数据，旧请求已失效。'), cleared + conflicts), {
        clearedCount: cleared,
      });
    }
    if (conflicts) throw batchConflictError(t('卡片的排程已变化，无法撤销。'), conflicts);
    if (!batches.size && unique.size > 1) throw batchConflictError(t('卡片的排程已变化，无法撤销。'), unique.size);
    if (batches.size) {
      let mismatch = unique.size;
      for (const { size, count } of batches.values())
        mismatch = Math.min(mismatch, Math.max(size, unique.size) - count);
      if (mismatch) throw batchConflictError(t('卡片的排程已变化，无法撤销。'), mismatch);
    }
    for (const { id, before, eventId } of unique.values()) {
      const current = readSchedule(ctx.store.repository, id)!;
      writeSchedule(ctx.store.repository, id, before);
      if (priorities.has(id)) ctx.store.updateNodePriority(id, priorities.get(id)!);
      if (!preserveBurial && !before.buried) clearCardBuriedUntil(ctx.store.repository, id);
      recordScheduleUndo(ctx.store.repository, id, ctx.now(), current, before, eventId);
    }
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
}
