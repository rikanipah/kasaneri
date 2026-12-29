/** 卡片留存判断、搁置、直接先修父卡联动搁置与跨日搁置过期清理。 */
import { randomUUID } from 'node:crypto';
import { t } from '../../core/i18n';
import type { Material } from '../../core/model';
import { nextDayStartMs } from '../../core/study-day';
import { todoOrigin } from '../../core/todo-cycle';
import {
  clearTodoExtras,
  localScheduleEvent,
  parseSchedule,
  readSchedule,
  recordScheduleUndo,
  recordStudyChange,
  type Schedule,
  scheduleUndoStatus,
  takeTodoSnapshot,
  writeSchedule,
} from '../../sync/op-reducers';
import {
  deleteBuriedTagAndClear,
  expireBuriedStateForNode,
  hasBuriedTag,
  hasHoldTag,
  isSelectedChildInParentShortTerm,
  listDirectPrerequisiteParentsToBury,
  listExpiredBuriedNodeIds,
  queryPreHoldRestoreState,
  resetReadingStateForPause,
  setCardBuriedRows,
  setCardHoldRows,
} from '../store';
import { newReadingDueAt, registerStudyCard } from './enrollment';
import type { LifecycleEnv } from './env';

export type BuryChange = { id: string; before: Schedule; after: Schedule; eventId?: string };

export function setCardHold(
  ctx: LifecycleEnv,
  id: string,
  hold: boolean,
  groupId?: string,
  undoId?: string,
  size = 1,
): void {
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
    else
      recordStudyChange(
        ctx.store.repository,
        id,
        ctx.now(),
        before,
        after,
        undefined,
        {
          groupId,
          operation: hold && !before.reading.enabled && !before.review?.enabled ? 'hold-disabled' : 'schedule',
        },
        { ...(groupId ? { batch: { id: groupId, size } } : {}), ...(todoBefore ? { todoBefore } : {}) },
      );
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
}

export function buryCardRecord(ctx: LifecycleEnv, id: string): BuryChange {
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  if (hasHoldTag(ctx.store.repository, id)) throw Error(t('处于留存判断的卡片不提供此操作。'));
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
    const enabled = stage === 0 ? settings.buryNew : stage === 2 ? settings.buryReview : settings.buryLearning;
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
