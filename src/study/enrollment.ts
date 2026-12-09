/** 卡片学习登记、启停队列、搁置、留存判定与标签写库事务。 */
import { randomUUID } from 'node:crypto';
import { t } from '../core/i18n';
import { DEFAULT_REVIEW_DECK_ID, type Material } from '../core/model';
import { dayStartMs, nextDayStartMs } from '../core/study-day';
import type { StudySettings } from '../core/settings';
import type { Repository } from '../data/database';
import type { DeckProfiles } from '../folders/decks';
import { latestZoneMembership, recordMemoryEvent } from '../sync/memory-ops';
import { readSchedule, recordStudyChange, sameSchedule, writeSchedule, type Schedule } from '../sync/study-changes';

type Row = Record<string, unknown>;
export type BuryChange = { id: string; before: Schedule; after: Schedule };

export interface EnrollmentContext {
  repository: Repository;
  profiles: DeckProfiles;
  settings: StudySettings;
  now(): number;
  reviewDeckOf(id: string): string;
  schedulerForDeck(folderId: string | null): any;
  clearQueues(): void;
  invalidate(): void;
}

export function registerStudyCard(ctx: EnrollmentContext, id: string, reviewDeckId?: string): void {
  const node = ctx.repository.query('SELECT kind FROM nodes WHERE id=? AND deleted_at IS NULL').get(id);
  if (!node || node.kind === 'folder') return;
  const now = ctx.now();
  if (node.kind === 'cloze') {
    if (
      reviewDeckId !== undefined &&
      !ctx.repository.query('SELECT 1 FROM review_decks WHERE id=? AND deleted_at IS NULL').get(reviewDeckId)
    ) {
      throw Error(t('目标位置不存在。'));
    }
    const membership =
      reviewDeckId === undefined && !ctx.repository.query('SELECT 1 FROM review_cards WHERE node_id=?').get(id)
        ? latestZoneMembership(ctx.repository, 'review_deck_card', id)
        : null;
    const insert = (deckId: string) => {
      const card = { ...ctx.schedulerForDeck(deckId).newCard({ now: new Date(now) }), cardId: id };
      const version = ctx.profiles.resolve(deckId).fsrsVersion;
      return ctx.repository
        .query(`INSERT OR IGNORE INTO review_cards
        (node_id,algorithm,algorithm_version,state,due_at,updated_at,stage,enabled,review_deck_id)
        VALUES(?,'fsrs',?,?,?,?,0,0,?)`)
        .run(id, 'ts-fsrs/6.0.0:' + (version || 'FSRS-6'), JSON.stringify(card), now, now, deckId);
    };
    if (reviewDeckId === undefined) insert(membership?.containerId ?? DEFAULT_REVIEW_DECK_ID);
    else
      ctx.repository.transaction(() => {
        const inserted = insert(reviewDeckId).changes;
        const updated = ctx.repository
          .query('UPDATE review_cards SET review_deck_id=? WHERE node_id=? AND review_deck_id<>?')
          .run(reviewDeckId, id, reviewDeckId).changes;
        if (inserted || updated)
          recordMemoryEvent(
            ctx.repository,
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
  const active =
    node.kind === 'cloze' &&
    !!ctx.repository.query('SELECT enabled FROM review_cards WHERE node_id=?').get(id)?.enabled;
  ctx.repository
    .query('INSERT OR IGNORE INTO reading_state(node_id,due_at,enabled) VALUES(?,?,?)')
    .run(id, now, active ? 0 : 1);
  ctx.invalidate();
}

export function setCardEnabled(
  ctx: EnrollmentContext,
  id: string,
  enabled: boolean,
  memoryMode: 'preserve' | 'new' = 'preserve',
) {
  if (memoryMode !== 'preserve' && memoryMode !== 'new') throw Error(t('复习模式无效。'));
  if (memoryMode === 'new' && !enabled) throw Error(t('复习模式无效。'));
  const node = ctx.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  if (memoryMode === 'new' && node.kind !== 'cloze') throw Error(t('复习模式无效。'));
  registerStudyCard(ctx, id);
  const table = node.kind === 'cloze' ? 'review_cards' : 'reading_state';
  if (
    node.kind === 'cloze' &&
    enabled &&
    !ctx.repository.query('SELECT study_ready FROM nodes WHERE id=?').get(id)?.study_ready
  ) {
    throw Error(t('请先补全检测内容和答案，再加入复习。'));
  }
  const change = ctx.repository.transaction(() => {
    const before = readSchedule(ctx.repository, id)!;
    if ((node.kind === 'cloze' ? before.review?.enabled : before.reading.enabled) === Number(enabled)) return null;
    const now = ctx.now();
    ctx.repository.query(`UPDATE ${table} SET enabled=?,revision=revision+1 WHERE node_id=?`).run(enabled ? 1 : 0, id);
    if (node.kind === 'cloze') {
      if (enabled)
        ctx.repository.query('UPDATE reading_state SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
      else
        ctx.repository
          .query(
            'UPDATE reading_state SET enabled=1,due_at=?,interval_ms=0,reps=0,last_read_at=NULL,revision=revision+1 WHERE node_id=?',
          )
          .run(now, id);
    }
    let learned = false;
    try {
      learned = JSON.parse(before.review?.state ?? '{}')?.lastReviewAt != null;
    } catch {}
    if (node.kind === 'cloze' && enabled && before.review?.enabled === 0 && (!learned || memoryMode === 'new')) {
      const deckId = ctx.reviewDeckOf(id),
        profile = ctx.profiles.resolve(deckId);
      const card = { ...ctx.schedulerForDeck(deckId).newCard({ now: new Date(now) }), cardId: id };
      ctx.repository
        .query(`UPDATE review_cards SET state=?,due_at=?,stage=0,day_learning=0,learning_step=0,algorithm_version=?,revision=revision+1
        WHERE node_id=?`)
        .run(JSON.stringify(card), now, 'ts-fsrs/6.0.0:' + (profile.fsrsVersion || 'FSRS-6'), id);
    }
    const after = readSchedule(ctx.repository, id)!;
    recordStudyChange(ctx.repository, id, now, before, after);
    return { id, before, after };
  });
  ctx.clearQueues();
  ctx.invalidate();
  return change;
}

export function setCardPushEnabled(ctx: EnrollmentContext, id: string, enabled: boolean): void {
  const node = ctx.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  if (
    node.kind === 'cloze' &&
    ctx.repository.query('SELECT enabled FROM review_cards WHERE node_id=?').get(id)?.enabled
  ) {
    throw Error(t('请先暂停复习，再调整推送。'));
  }
  ctx.repository.transaction(() => {
    const before = readSchedule(ctx.repository, id)!;
    if (before.reading.enabled === Number(enabled)) return;
    ctx.repository
      .query('UPDATE reading_state SET enabled=?,revision=revision+1 WHERE node_id=?')
      .run(enabled ? 1 : 0, id);
    recordStudyChange(ctx.repository, id, ctx.now(), before, readSchedule(ctx.repository, id)!);
  });
  ctx.clearQueues();
  ctx.invalidate();
}

export function restoreEnabledBatch(
  ctx: EnrollmentContext,
  changes: { id: string; before: Schedule; after: Schedule }[],
  preserveBurial = false,
): void {
  ctx.repository.transaction(() => {
    for (const { id, before, after } of changes) {
      const current = readSchedule(ctx.repository, id);
      if (!ctx.repository.getNode(id) || !current || !sameSchedule(current, after)) {
        throw Error(t('卡片的排程已变化，无法撤销。'));
      }
      writeSchedule(ctx.repository, id, before);
      if (!preserveBurial) {
        ctx.repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(id);
        ctx.repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(id);
      }
      recordStudyChange(ctx.repository, id, ctx.now(), current, before);
    }
  });
  ctx.clearQueues();
  ctx.invalidate();
}

export function setCardHold(ctx: EnrollmentContext, id: string, hold: boolean): void {
  const node = ctx.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  ctx.repository.transaction(() => {
    const before = readSchedule(ctx.repository, id)!;
    if (hold) {
      ctx.repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'hold')").run(id);
      ctx.repository.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
      ctx.repository.query('UPDATE reading_state SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
    } else {
      ctx.repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='hold'").run(id);
      ctx.repository.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(id);
    }
    recordStudyChange(ctx.repository, id, ctx.now(), before, readSchedule(ctx.repository, id)!);
  });
  ctx.clearQueues();
  ctx.invalidate();
}

export function buryCardRecord(ctx: EnrollmentContext, id: string): BuryChange {
  const node = ctx.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  return ctx.repository.transaction(() => {
    const before = readSchedule(ctx.repository, id)!;
    const now = ctx.now();
    const until = nextDayStartMs(now, ctx.settings.dayStartHour);
    ctx.repository.query('UPDATE review_cards SET buried_until=?,revision=revision+1 WHERE node_id=?').run(until, id);
    ctx.repository.query('UPDATE reading_state SET buried_until=?,revision=revision+1 WHERE node_id=?').run(until, id);
    ctx.repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'buried')").run(id);
    const after = readSchedule(ctx.repository, id)!;
    recordStudyChange(ctx.repository, id, now, before, after);
    return { id, before, after };
  });
}

export function unburyCard(ctx: EnrollmentContext, id: string) {
  const node = ctx.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  registerStudyCard(ctx, id);
  const change = ctx.repository.transaction(() => {
    if (!ctx.repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='buried'").get(id)) return null;
    const before = readSchedule(ctx.repository, id)!,
      now = ctx.now();
    ctx.repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
    ctx.repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(id);
    ctx.repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(id);
    const table =
      !before.review ||
      (!before.review.enabled &&
        before.reading.due_at > now &&
        before.reading.due_at === dayStartMs(before.reading.due_at, ctx.settings.dayStartHour))
        ? 'reading_state'
        : 'review_cards';
    ctx.repository
      .query('UPDATE ' + table + ' SET due_at=MIN(due_at,?),revision=revision+1 WHERE node_id=?')
      .run(now, id);
    const after = readSchedule(ctx.repository, id)!;
    recordStudyChange(ctx.repository, id, now, before, after);
    return { id, before, after };
  });
  ctx.clearQueues();
  ctx.invalidate();
  return change;
}

export function buryRelatedCards(
  ctx: EnrollmentContext,
  node: Material,
  now: number,
): Array<{ id: string; revision: number; dueAt: number; buriedAt: number }> {
  const profile = ctx.profiles.resolve(ctx.reviewDeckOf(node.id));
  if (!profile.buryNew && !profile.buryReview && !profile.buryLearning) return [];
  const limit = nextDayStartMs(now, ctx.settings.dayStartHour);
  const rows = ctx.repository
    .query(`SELECT r.node_id AS id,r.stage,r.due_at AS dueAt,r.revision
    FROM review_cards r JOIN nodes n ON n.id=r.node_id
    WHERE n.deleted_at IS NULL AND n.kind='cloze' AND n.study_ready=1 AND r.enabled=1 AND r.due_at<?
      AND n.id IN(SELECT parent_id FROM card_relations WHERE child_id=? AND kind='memory')`)
    .all(limit, node.id) as Row[];
  const buried: Array<{ id: string; revision: number; dueAt: number; buriedAt: number }> = [];
  for (const row of rows) {
    const stage = Number(row.stage);
    const enabled = stage === 0 ? profile.buryNew : stage === 2 ? profile.buryReview : profile.buryLearning;
    if (!enabled) continue;
    const id = String(row.id),
      before = readSchedule(ctx.repository, id);
    ctx.repository
      .query('UPDATE review_cards SET due_at=?,buried_until=?,revision=revision+1,updated_at=? WHERE node_id=?')
      .run(limit, limit, now, id);
    ctx.repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'buried')").run(id);
    const after = readSchedule(ctx.repository, id);
    if (before && after)
      recordStudyChange(ctx.repository, id, now, before, after, { id: randomUUID(), kind: 'fsrs', at: now });
    buried.push({ id, revision: Number(row.revision), dueAt: Number(row.dueAt), buriedAt: limit });
  }
  return buried;
}

export function cleanupExpiredBuriedTags(ctx: EnrollmentContext, now: number): void {
  const rows = ctx.repository
    .query(`SELECT t.node_id FROM node_tags t
    JOIN nodes n ON n.id=t.node_id
    LEFT JOIN review_cards r ON r.node_id=n.id
    LEFT JOIN reading_state s ON s.node_id=n.id
    WHERE t.tag='buried' AND (
      CASE WHEN n.kind='cloze' AND COALESCE(r.enabled,0)=1
        THEN COALESCE(r.buried_until,0)<=?
        ELSE COALESCE(s.buried_until,0)<=? END
    )`)
    .all(now, now) as Row[];
  if (!rows.length) return;
  ctx.repository.transaction(() => {
    for (const row of rows) {
      const id = String(row.node_id),
        before = readSchedule(ctx.repository, id);
      ctx.repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='buried'").run(id);
      ctx.repository
        .query('UPDATE review_cards SET buried_until=0 WHERE node_id=? AND COALESCE(buried_until,0)<=?')
        .run(id, now);
      ctx.repository
        .query('UPDATE reading_state SET buried_until=0 WHERE node_id=? AND COALESCE(buried_until,0)<=?')
        .run(id, now);
      const after = readSchedule(ctx.repository, id);
      if (before && after)
        recordStudyChange(ctx.repository, id, now, before, after, {
          id: 'unbury-rollover-' + id + '-' + now,
          kind: 'fsrs',
          at: now,
        });
    }
  });
}
