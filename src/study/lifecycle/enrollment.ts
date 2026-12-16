/** 卡片学习登记、启停队列、搁置、留存判定与标签写库事务。 */
import { randomUUID } from 'node:crypto';
import {todoOrigin} from '../../core/todo-cycle';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID, type Material } from '../../core/model';
import { nextDayStartMs, offsetStudyDayStart } from '../../core/study-day';
import {
  latestZoneMembership,
  rememberTodoStart,
  localScheduleEvent,
  parseSchedule,
  takeTodoSnapshot,
  clearTodoExtras,
  readSchedule,
  recordMemoryEvent,
  recordStudyChange,
  sameScheduleStrict,
  type Schedule,
  writeSchedule,
} from '../../sync/op-reducers';
import { scheduleUndoStatus, recordScheduleUndo } from '../../sync/op-reducers';
import {
  clearCardBuriedUntil,
  deleteBuriedTagAndClear,
  disableReadingState,
  expireBuriedStateForNode,
  getActiveNodeKind,
  hasActiveReviewDeck,
  hasBuriedTag,
  hasHoldTag,
  hasReviewCardRow,
  insertReadingStateIfMissing,
  isSelectedChildInParentShortTerm,
  insertReviewCardIfMissing,
  isReviewCardEnabledFlag,
  listDirectPrerequisiteParentsToBury,
  listExpiredBuriedNodeIds,
  queryPreHoldRestoreState,
  markClozeStudyEnabled,
  resetReadingStateForPause,
  resetReviewCardToNew,
  setCardBuriedRows,
  setCardHoldRows,
  setScheduleTableEnabled,
  updateReviewDeckIfChanged,
} from '../store';
import type { LifecycleEnv } from './env';

export type BuryChange = { id: string; before: Schedule; after: Schedule; eventId?: string };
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
    const state = JSON.parse(String(stateJson ?? '{}')) as
      | { lastReviewAt?: unknown; reps?: unknown; stability?: unknown }
      | null;
    if (!state || typeof state !== 'object') return false;
    return state.lastReviewAt != null || Number(state.reps) > 0 || Number(state.stability) > 0;
  } catch {
    return false;
  }
}

function needsMemoryChoice(ctx: LifecycleEnv, id: string): boolean {
  if (getActiveNodeKind(ctx.store.repository, id) !== 'cloze') return false;
  const review = ctx.store.getRawReviewCardRow(id);
  if (!review || Number(review.enabled) === 1 || !hasContinuableMemory(review.state)) return false;
  const reading = ctx.store.getRawReadingStateRow(id);
  if (!reading || Number(reading.enabled) === 1) return true;
  // 双队列均关闭时，仅已完成且未进入留存判断的检测卡可选择如何延续记忆。
  return !hasHoldTag(ctx.store.repository, id) && ctx.store.isReadingDismissed(id);
}

export function previewEnrollment(ctx: LifecycleEnv, ids: string[]): EnrollmentPreview {
  ids = [...new Set(ids)];
  const choiceIds: string[] = [];
  for (const id of ids) {
    const node = ctx.store.repository.getNode(id);
    if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
    if (needsMemoryChoice(ctx, id)) choiceIds.push(id);
  }
  return {
    total: ids.length,
    direct: ids.length - choiceIds.length,
    needChoice: choiceIds.length,
    choiceIds,
  };
}

export function registerStudyCard(ctx: LifecycleEnv, id: string, reviewDeckId?: string): void {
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
  const dueAt = settings.newCardWaitDays > 0 ? newReadingDueAt(now, settings) : now;
  if (insertReadingStateIfMissing(ctx.store.repository, id, dueAt, active ? 0 : 1))
    rememberTodoStart(ctx.store.repository, id, dueAt, todoOrigin(settings));
  ctx.cacheHub.invalidate();
}

export function setCardEnabled(
  ctx: LifecycleEnv,
  id: string,
  enabled: boolean,
  memoryMode: EnrollmentMemoryMode = 'preserve',
  batch?: { id: string; size: number },
) {
  if (memoryMode !== 'preserve' && memoryMode !== 'new') throw Error(t('复习模式无效。'));
  if (memoryMode === 'new' && !enabled) throw Error(t('复习模式无效。'));
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  if (memoryMode === 'new' && node.kind !== 'cloze') throw Error(t('复习模式无效。'));
  if (hasHoldTag(ctx.store.repository, id)) {
    throw Error(t('已加入留存判定：先放进暂存点，之后可在浏览卡片里取消或删除。'));
  }
  registerStudyCard(ctx, id);
  const table = node.kind === 'cloze' ? 'review_cards' : 'reading_state';
  const change = ctx.store.repository.transaction(() => {
    const before = readSchedule(ctx.store.repository, id)!;
    if ((node.kind === 'cloze' ? before.review?.enabled : before.reading.enabled) === Number(enabled)) return null;
    const now = ctx.now();
    const todoBefore = node.kind === 'cloze' ? takeTodoSnapshot(ctx.store.repository, id) : undefined;
    if (todoBefore) clearTodoExtras(ctx.store.repository, id);
    setScheduleTableEnabled(ctx.store.repository, table, id, enabled);
    if (node.kind === 'cloze') {
      if (enabled) {
        disableReadingState(ctx.store.repository, id);
        markClozeStudyEnabled(ctx.store.repository, id);
      } else {
        resetReadingStateForPause(ctx.store.repository, id, newReadingDueAt(now, ctx.pool.getSettings()));
        if(ctx.store.repository.ascendingTodoPriority)ctx.store.repository.setSetting('todoOrigin:'+id,todoOrigin(ctx.pool.getSettings(),true));
      }
    }
    const learned = hasContinuableMemory(before.review?.state);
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
          recordStudyChange(ctx.store.repository, id, now, before, after, undefined, {
            category: 'operation',
            operation: 'reset-review-data',
            groupId,
          }, { batch });
        eventId = recordStudyChange(ctx.store.repository, id, now, before, after, undefined, {
          category: 'review',
          operation: 'enroll-review',
          ...(resetChosen ? { reset: true } : {}),
          groupId,
        }, { batch, todoBefore });
      } else {
        eventId = recordStudyChange(ctx.store.repository, id, now, before, after, undefined, {
          category: 'review',
          operation: 'pause-todo',
          groupId,
        }, { batch, todoBefore });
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
) {
  if (decisions !== undefined && (!decisions || typeof decisions !== 'object' || Array.isArray(decisions)))
    throw Error(t('复习模式无效。'));
  return ctx.store.repository.transaction(() => {
    const unique = [...new Set(ids)];
    let size = 0;
    for (const id of unique) {
      const node = ctx.store.repository.getNode(id);
      if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
      const active = node.kind === 'cloze'
        ? isReviewCardEnabledFlag(ctx.store.repository, id)
        : Number(ctx.store.getRawReadingStateRow(id)?.enabled ?? 1) === 1;
      if (active !== enabled) size++;
      const decision = decisions?.[id];
      if (decision !== undefined && (!enabled || node.kind !== 'cloze' || !['preserve', 'new'].includes(decision)))
        throw Error(t('复习模式无效。'));
      if (enabled && needsMemoryChoice(ctx, id)) {
        const mode = decisions?.[id];
        if (mode !== 'preserve' && mode !== 'new') throw Error(t('卡片状态已变化，请重新确认。'));
      }
    }
    const batch = { id: randomUUID(), size };
    const changes = unique.flatMap(id => {
      const decision = enabled ? decisions?.[id] : undefined;
      return setCardEnabled(ctx, id, enabled, decision ?? 'preserve', batch) ?? [];
    });
    if (changes.length !== size) throw Error(t('卡片状态已变化，请重新确认。'));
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
    ) ambiguous.add(change.id);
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
    if (!batches.size && unique.size > 1)
      throw batchConflictError(t('卡片的排程已变化，无法撤销。'), unique.size);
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

export function setCardHold(ctx: LifecycleEnv, id: string, hold: boolean, groupId?: string, undoId?: string, size = 1): void {
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  ctx.store.repository.transaction(() => {
    if (hasHoldTag(ctx.store.repository, id) === hold) {
      if (undoId) throw Error(t('卡片的排程已变化，无法撤销。'));
      return;
    }
    if (hold) registerStudyCard(ctx, id);
    const restore = hold ? undefined : queryPreHoldRestoreState(ctx.store.repository, id);
    const before = readSchedule(ctx.store.repository, id)!;
    const db = ctx.store.repository;
    // 撤销转换后取消留存，旧到期日与原初值必须一起回退，且不可覆盖后续操作。
    if (db.ascendingTodoPriority && hold && undoId) {
      const row = localScheduleEvent(db, id, undoId);
      if (row && JSON.parse(row.after_state).todoBefore) {
        const prior = parseSchedule(row.before_state);
        const status = scheduleUndoStatus(db, id, undoId, prior, before);
        if (!prior.hold || typeof status === 'string') throw Error(t('卡片的排程已变化，无法撤销。'));
        writeSchedule(db, id, prior);
        recordScheduleUndo(db, id, ctx.now(), before, prior, undoId);
        return;
      }
    }
    let todoBefore: unknown[] | undefined;
    // 留存期间改为主题或提取卡后，原复习身份只能转入新待办。
    if (restore?.reviewEnabled && node.kind !== 'cloze') {
      const settings = ctx.pool.getSettings();
      if (db.ascendingTodoPriority) {
        todoBefore = takeTodoSnapshot(db, id);
        clearTodoExtras(db, id);
        db.setSetting('todoOrigin:' + id, todoOrigin(settings));
      }
      setCardHoldRows(db, id, { reviewEnabled: false, pushEnabled: false });
      resetReadingStateForPause(db, id, newReadingDueAt(ctx.now(), settings));
    } else {
      setCardHoldRows(db, id, restore ?? 'hold');
    }
    const after = readSchedule(ctx.store.repository, id)!;
    if (undoId) recordScheduleUndo(ctx.store.repository, id, ctx.now(), before, after, undoId);
    else recordStudyChange(ctx.store.repository, id, ctx.now(), before, after, undefined, {
      groupId,
      operation: hold && !before.reading.enabled && !before.review?.enabled ? 'hold-disabled' : 'schedule',
    }, { ...(groupId ? { batch: { id: groupId, size } } : {}), ...(todoBefore ? { todoBefore } : {}) });
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
}

export function buryCardRecord(ctx: LifecycleEnv, id: string): BuryChange {
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  return ctx.store.repository.transaction(() => {
    const before = readSchedule(ctx.store.repository, id)!;
    const now = ctx.now();
    const until = nextDayStartMs(now, ctx.pool.getSettings().dayStartHour);
    setCardBuriedRows(ctx.store.repository, id, until);
    const after = readSchedule(ctx.store.repository, id)!;
    const eventId = recordStudyChange(ctx.store.repository, id, now, before, after);
    return { id, before, after, eventId: eventId ?? undefined };
  });
}

export function unburyCard(ctx: LifecycleEnv, id: string) {
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  const change = ctx.store.repository.transaction(() => {
    if (!hasBuriedTag(ctx.store.repository, id)) return null;
    const before = readSchedule(ctx.store.repository, id)!;
    const now = ctx.now();
    // 解除搁置只移除搁置限制，不改写原到期日与算法排程（待办、复习一致）。
    deleteBuriedTagAndClear(ctx.store.repository, id);
    const after = readSchedule(ctx.store.repository, id)!;
    const eventId = recordStudyChange(ctx.store.repository, id, now, before, after);
    return { id, before, after, eventId: eventId ?? undefined };
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
  return change;
}

export function buryRelatedCards(
  ctx: LifecycleEnv,
  node: Material,
  now: number,
  exceptParentId?: string,
): Array<{ id: string; revision: number; dueAt: number; buriedAt: number }> {
  const settings = ctx.pool.getSettings();
  if (!settings.buryNew && !settings.buryReview && !settings.buryLearning) return [];
  // 三项开关为全局设置，且只作用于已达标先修子卡的直接手动先修父卡；未达标由先修父卡锁定处理。
  ctx.cacheHub.dependencies.invalidate();
  if (!ctx.cacheHub.dependencies.mastered(node.id)) return [];
  const limit = nextDayStartMs(now, settings.dayStartHour);
  const rows = listDirectPrerequisiteParentsToBury(ctx.store.repository, node.id, limit, now);
  if (!rows.length) return [];
  const blocked = ctx.cacheHub.blockedIds();
  const buried: Array<{ id: string; revision: number; dueAt: number; buriedAt: number }> = [];
  for (const row of rows) {
    const stage = Number(row.stage);
    const enabled =
      stage === 0 ? settings.buryNew : stage === 2 ? settings.buryReview : settings.buryLearning;
    if (!enabled || (stage !== 0 && stage !== 1 && stage !== 2 && stage !== 3)) continue;
    const id = String(row.id);
    if (id === exceptParentId || blocked.has(id)) continue;
    // 同一整体短期闭环内（父卡重来时勾选本子卡）先修父卡不被联动搁置挡到下一学习日。
    if (isSelectedChildInParentShortTerm(ctx.store.repository, node.id, id)) continue;
    const before = readSchedule(ctx.store.repository, id);
    if (!before || before.buried) continue;
    setCardBuriedRows(ctx.store.repository, id, limit);
    const after = readSchedule(ctx.store.repository, id);
    if (before && after)
      recordStudyChange(ctx.store.repository, id, now, before, after, { id: randomUUID(), kind: 'fsrs', at: now });
    buried.push({ id, revision: Number(row.revision), dueAt: Number(row.dueAt), buriedAt: limit });
  }
  return buried;
}

export function cleanupExpiredBuriedTags(ctx: LifecycleEnv, now: number): void {
  const ids = listExpiredBuriedNodeIds(ctx.store.repository, now);
  if (!ids.length) return;
  ctx.store.repository.transaction(() => {
    for (const id of ids) {
      const before = readSchedule(ctx.store.repository, id);
      expireBuriedStateForNode(ctx.store.repository, id, now);
      const after = readSchedule(ctx.store.repository, id);
      if (before && after)
        recordStudyChange(ctx.store.repository, id, now, before, after, {
          id: 'unbury-rollover-' + id + '-' + now,
          kind: 'fsrs',
          at: now,
        });
    }
  });
}
