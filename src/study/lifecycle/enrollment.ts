/** 卡片学习登记、启停队列、搁置、留存判定与标签写库事务。 */
import { randomUUID } from 'node:crypto';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID, type Material } from '../../core/model';
import { dayStartMs, nextDayStartMs } from '../../core/study-day';
import {
  latestZoneMembership,
  readSchedule,
  recordMemoryEvent,
  recordStudyChange,
  sameSchedule,
  type Schedule,
  writeSchedule,
} from '../../sync/op-reducers';
import {
  burySiblingReviewCard,
  clampDueAtForUnbury,
  clearCardBuriedUntil,
  deleteBuriedTagAndClear,
  disableReadingState,
  expireBuriedStateForNode,
  getActiveNodeKind,
  hasActiveReviewDeck,
  hasBuriedTag,
  hasReviewCardRow,
  insertReadingStateIfMissing,
  insertReviewCardIfMissing,
  isNodeStudyReadyFlag,
  isReviewCardEnabledFlag,
  listExpiredBuriedNodeIds,
  listRelatedReviewCardsToBury,
  resetReadingStateToDue,
  resetReviewCardToNew,
  setCardBuriedRows,
  setCardHoldRows,
  setScheduleTableEnabled,
  updateReviewDeckIfChanged,
} from '../store';
import type { LifecycleEnv } from './env';

export type BuryChange = { id: string; before: Schedule; after: Schedule };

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
  insertReadingStateIfMissing(ctx.store.repository, id, now, active ? 0 : 1);
  ctx.cacheHub.invalidate();
}

export function setCardEnabled(
  ctx: LifecycleEnv,
  id: string,
  enabled: boolean,
  memoryMode: 'preserve' | 'new' = 'preserve',
) {
  if (memoryMode !== 'preserve' && memoryMode !== 'new') throw Error(t('复习模式无效。'));
  if (memoryMode === 'new' && !enabled) throw Error(t('复习模式无效。'));
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  if (memoryMode === 'new' && node.kind !== 'cloze') throw Error(t('复习模式无效。'));
  registerStudyCard(ctx, id);
  const table = node.kind === 'cloze' ? 'review_cards' : 'reading_state';
  if (node.kind === 'cloze' && enabled && !isNodeStudyReadyFlag(ctx.store.repository, id)) {
    throw Error(t('请先补全检测内容和答案，再加入复习。'));
  }
  const change = ctx.store.repository.transaction(() => {
    const before = readSchedule(ctx.store.repository, id)!;
    if ((node.kind === 'cloze' ? before.review?.enabled : before.reading.enabled) === Number(enabled)) return null;
    const now = ctx.now();
    setScheduleTableEnabled(ctx.store.repository, table, id, enabled);
    if (node.kind === 'cloze') {
      if (enabled) disableReadingState(ctx.store.repository, id);
      else resetReadingStateToDue(ctx.store.repository, id, now);
    }
    let learned = false;
    try {
      learned = JSON.parse(before.review?.state ?? '{}')?.lastReviewAt != null;
    } catch {}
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
    recordStudyChange(ctx.store.repository, id, now, before, after);
    return { id, before, after };
  });
  ctx.clearQueues();
  ctx.cacheHub.invalidate();
  return change;
}

export function setCardPushEnabled(ctx: LifecycleEnv, id: string, enabled: boolean): void {
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  if (node.kind === 'cloze' && isReviewCardEnabledFlag(ctx.store.repository, id)) {
    throw Error(t('请先暂停复习，再调整推送。'));
  }
  ctx.store.repository.transaction(() => {
    const before = readSchedule(ctx.store.repository, id)!;
    if (before.reading.enabled === Number(enabled)) return;
    setScheduleTableEnabled(ctx.store.repository, 'reading_state', id, enabled);
    recordStudyChange(ctx.store.repository, id, ctx.now(), before, readSchedule(ctx.store.repository, id)!);
  });
  ctx.clearQueues();
  ctx.cacheHub.invalidate();
}

export function restoreEnabledBatch(
  ctx: LifecycleEnv,
  changes: { id: string; before: Schedule; after: Schedule }[],
  preserveBurial = false,
): void {
  ctx.store.repository.transaction(() => {
    for (const { id, before, after } of changes) {
      const current = readSchedule(ctx.store.repository, id);
      if (!ctx.store.repository.getNode(id) || !current || !sameSchedule(current, after)) {
        throw Error(t('卡片的排程已变化，无法撤销。'));
      }
      writeSchedule(ctx.store.repository, id, before);
      if (!preserveBurial) clearCardBuriedUntil(ctx.store.repository, id);
      recordStudyChange(ctx.store.repository, id, ctx.now(), current, before);
    }
  });
  ctx.clearQueues();
  ctx.cacheHub.invalidate();
}

export function setCardHold(ctx: LifecycleEnv, id: string, hold: boolean): void {
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  ctx.store.repository.transaction(() => {
    const before = readSchedule(ctx.store.repository, id)!;
    setCardHoldRows(ctx.store.repository, id, hold);
    recordStudyChange(ctx.store.repository, id, ctx.now(), before, readSchedule(ctx.store.repository, id)!);
  });
  ctx.clearQueues();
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
    recordStudyChange(ctx.store.repository, id, now, before, after);
    return { id, before, after };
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
    deleteBuriedTagAndClear(ctx.store.repository, id);
    const table =
      !before.review ||
      (!before.review.enabled &&
        before.reading.due_at > now &&
        before.reading.due_at === dayStartMs(before.reading.due_at, ctx.pool.getSettings().dayStartHour))
        ? 'reading_state'
        : 'review_cards';
    clampDueAtForUnbury(ctx.store.repository, table, now, id);
    const after = readSchedule(ctx.store.repository, id)!;
    recordStudyChange(ctx.store.repository, id, now, before, after);
    return { id, before, after };
  });
  ctx.clearQueues();
  ctx.cacheHub.invalidate();
  return change;
}

export function buryRelatedCards(
  ctx: LifecycleEnv,
  node: Material,
  now: number,
): Array<{ id: string; revision: number; dueAt: number; buriedAt: number }> {
  const profile = ctx.pool.getProfiles().resolve(ctx.store.getReviewDeckId(node.id));
  if (!profile.buryNew && !profile.buryReview && !profile.buryLearning) return [];
  const limit = nextDayStartMs(now, ctx.pool.getSettings().dayStartHour);
  const rows = listRelatedReviewCardsToBury(ctx.store.repository, limit, node.id);
  const buried: Array<{ id: string; revision: number; dueAt: number; buriedAt: number }> = [];
  for (const row of rows) {
    const stage = Number(row.stage);
    const enabled = stage === 0 ? profile.buryNew : stage === 2 ? profile.buryReview : profile.buryLearning;
    if (!enabled) continue;
    const id = String(row.id);
    const before = readSchedule(ctx.store.repository, id);
    burySiblingReviewCard(ctx.store.repository, id, limit, now);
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
