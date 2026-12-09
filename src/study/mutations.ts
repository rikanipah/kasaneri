/** 卡片排程重排、类型转换与记忆重置事务。 */
import { t } from '../core/i18n';
import { studyReady } from '../core/image-occlusion';
import { highlightOfKind, locateAnchor, makeAnchor } from '../content/anchors';
import { cardDocuments } from '../core/attachment-document';
import { offsetStudyDayStart, studyDayInterval } from '../core/study-day';
import type { StudySettings } from '../core/settings';
import type { Repository } from '../data/database';
import type { DeckProfiles } from '../folders/decks';
import { readSchedule, recordStudyChange, writeSchedule, type Schedule } from '../sync/study-changes';
import { reviewDeckScope } from './queue';

type Row = Record<string, unknown>;

export interface MutationContext {
  repository: Repository;
  profiles: DeckProfiles;
  settings: StudySettings;
  now(): number;
  register(id: string): void;
  reviewDeckOf(id: string): string;
  schedulerForDeck(folderId: string | null): any;
  ready(id: string, mode: 'cards' | 'reading'): unknown;
  clearQueues(): void;
  invalidate(): void;
}

function nextInterval(scheduler: any, state: any, retention: number): number {
  const model = scheduler?.model;
  if (!model) return 0;
  for (const input of [Number(state?.stability), state]) {
    try {
      const value = model.nextInterval(input, retention);
      if (Number.isFinite(value) && value > 0) return value;
    } catch {}
  }
  return 0;
}

export function rescheduleCards(ctx: MutationContext, folderId: string | null): number {
  const scope = reviewDeckScope(folderId);
  const rows = ctx.repository
    .query(`SELECT r.node_id AS id,r.state,r.due_at,r.review_deck_id AS deckId FROM review_cards r JOIN nodes n ON n.id=r.node_id
    WHERE n.kind='cloze' AND n.deleted_at IS NULL AND r.enabled=1 AND r.stage=2 ${scope.filter}`)
    .all(...scope.args) as Row[];
  const now = ctx.now();
  let changed = 0;
  ctx.repository.transaction(() => {
    for (const row of rows) {
      let state: any;
      try {
        state = JSON.parse(String(row.state));
      } catch {
        continue;
      }
      const stability = Number(state?.stability);
      if (!Number.isFinite(stability) || stability <= 0) continue;
      const deckId = String(row.deckId),
        profile = ctx.profiles.resolve(deckId);
      const interval = nextInterval(ctx.schedulerForDeck(deckId), state, profile.desiredRetention);
      if (!Number.isFinite(interval) || interval <= 0) continue;
      const last = state.lastReviewAt ? new Date(state.lastReviewAt).getTime() : now;
      const due = offsetStudyDayStart(last, ctx.settings.dayStartHour, Math.max(1, Math.round(interval)));
      const finalIntervalDays = studyDayInterval(last, due, ctx.settings.dayStartHour);
      if (
        Number(row.due_at) === due &&
        new Date(state.dueAt).getTime() === due &&
        state.finalIntervalDays === finalIntervalDays
      )
        continue;
      state.dueAt = new Date(due).toISOString();
      state.finalIntervalDays = finalIntervalDays;
      const id = String(row.id),
        before = readSchedule(ctx.repository, id);
      ctx.repository
        .query('UPDATE review_cards SET due_at=?,state=?,revision=revision+1,updated_at=? WHERE node_id=?')
        .run(due, JSON.stringify(state), now, id);
      const after = readSchedule(ctx.repository, id);
      if (before && after)
        recordStudyChange(ctx.repository, id, now, before, after, {
          id: 'reschedule-' + id + '-' + now,
          kind: 'fsrs',
          at: now,
        });
      changed++;
    }
  });
  return changed;
}

export function changeCardKind(ctx: MutationContext, id: string, kind: 'topic' | 'material' | 'cloze') {
  if (!['topic', 'material', 'cloze'].includes(kind)) throw Error(t('卡片类型无效。'));
  const node = ctx.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  if (node.kind === kind) return node;
  ctx.repository.transaction(() => {
    if (node.anchor)
      ctx.repository
        .query("UPDATE nodes SET anchor=json_set(anchor,'$.highlight',?) WHERE id=?")
        .run(highlightOfKind(kind), id);
    const merge = node.kind === 'cloze' && kind === 'material' && node.answer.trim() !== '';
    let content = node.content,
      answer = node.answer;
    if (merge) {
      const separator = '\n\n---\n\n';
      const prefix = content + separator;
      const answerAnchors = ctx.repository.anchors(id).filter(entry => entry.anchor.section === 'answer');
      const { content: front, answer: back } = cardDocuments(content, answer, node.documents);
      const answerOffset = front.text.length + separator.length;
      const documents = {
        content: {
          text: front.text + separator + back.text,
          objects: [...front.objects, ...back.objects.map(object => ({ ...object, at: object.at + answerOffset }))],
        },
        answer: { text: '', objects: [] },
      };
      content = prefix + answer;
      answer = '';
      ctx.repository.save({ id, revision: node.revision, content, answer, documents });
      for (const { id: childId, anchor } of answerAnchors) {
        const at = locateAnchor(node.answer, anchor);
        if (at < 0) continue;
        const from = prefix.length + at;
        const next = {
          ...makeAnchor(content, from, from + anchor.quote.length, 'question'),
          highlight: anchor.highlight,
        };
        ctx.repository.query('UPDATE nodes SET anchor=? WHERE id=?').run(JSON.stringify(next), childId);
      }
    }
    ctx.repository
      .query('UPDATE nodes SET kind=?,study_ready=?,updated_at=? WHERE id=?')
      .run(kind, studyReady(kind, content, answer), new Date(ctx.now()).toISOString(), id);
    ctx.register(id);
    ctx.repository.resetStudyForKindChange(id);
  });
  ctx.clearQueues();
  ctx.invalidate();
  return ctx.repository.getNode(id);
}

function resetClozeState(ctx: MutationContext, id: string, clearHistory: boolean) {
  const node = ctx.repository.getNode(id);
  if (!node || node.kind !== 'cloze' || !ctx.ready(id, 'cards')) throw Error(t('请选择已填写题目和答案的检测卡。'));
  const result = ctx.repository.transaction(() => {
    ctx.register(id);
    const before = readSchedule(ctx.repository, id)!;
    const now = ctx.now(),
      deckId = ctx.reviewDeckOf(id),
      profile = ctx.profiles.resolve(deckId);
    if (clearHistory) {
      for (const table of ['review_log', 'reading_log', 'study_operations']) {
        ctx.repository.query(`DELETE FROM ${table} WHERE node_id=?`).run(id);
      }
      ctx.repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='leech'").run(id);
    }
    const card = { ...ctx.schedulerForDeck(deckId).newCard({ now: new Date(now) }), cardId: id };
    const after: Schedule = {
      ...before,
      leech: false,
      reading: { ...before.reading, enabled: 0 },
      review: {
        enabled: 1,
        stage: 0,
        due_at: now,
        state: JSON.stringify(card),
        algorithm_version: 'ts-fsrs/6.0.0:' + profile.fsrsVersion,
      },
    };
    writeSchedule(ctx.repository, id, after);
    recordStudyChange(ctx.repository, id, now, before, after);
    return { id, before, after };
  });
  ctx.clearQueues();
  ctx.invalidate();
  return result;
}

export function resetCardMemory(ctx: MutationContext, id: string) {
  return resetClozeState(ctx, id, false);
}

export function clearCardMemoryHistory(ctx: MutationContext, id: string) {
  resetClozeState(ctx, id, true);
  return { id };
}
