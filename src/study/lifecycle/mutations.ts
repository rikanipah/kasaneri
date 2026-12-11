/** 卡片排程重排、类型转换与记忆重置事务。 */
import { t } from '../../core/i18n';
import { studyReady } from '../../core/image-occlusion';
import { highlightOfKind, locateAnchor, makeAnchor } from '../../content/anchors';
import { cardDocuments } from '../../core/attachment-document';
import { offsetStudyDayStart, studyDayInterval } from '../../core/study-day';
import { readSchedule, recordStudyChange, writeSchedule, type Schedule } from '../../sync/op-reducers';
import { reviewDeckScope } from '../store';
import {
  clearCardStudyHistory,
  listReviewCardsForReschedule,
  updateNodeAnchorHighlight,
  updateNodeAnchorJson,
  updateNodeKindAndStudyReady,
  updateRescheduledReviewCard,
} from '../store';
import { registerStudyCard } from './enrollment';
import type { LifecycleEnv } from './env';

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

export function rescheduleCards(ctx: LifecycleEnv, folderId: string | null): number {
  const scope = reviewDeckScope(folderId);
  const rows = listReviewCardsForReschedule(ctx.store.repository, scope.filter, scope.args);
  const now = ctx.now();
  let changed = 0;
  ctx.store.repository.transaction(() => {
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
        profile = ctx.pool.getProfiles().resolve(deckId);
      const interval = nextInterval(ctx.pool.schedulerForDeck(deckId), state, profile.desiredRetention);
      if (!Number.isFinite(interval) || interval <= 0) continue;
      const last = state.lastReviewAt ? new Date(state.lastReviewAt).getTime() : now;
      const due = offsetStudyDayStart(last, ctx.pool.getSettings().dayStartHour, Math.max(1, Math.round(interval)));
      const finalIntervalDays = studyDayInterval(last, due, ctx.pool.getSettings().dayStartHour);
      if (
        Number(row.due_at) === due &&
        new Date(state.dueAt).getTime() === due &&
        state.finalIntervalDays === finalIntervalDays
      )
        continue;
      state.dueAt = new Date(due).toISOString();
      state.finalIntervalDays = finalIntervalDays;
      const id = String(row.id),
        before = readSchedule(ctx.store.repository, id);
      updateRescheduledReviewCard(ctx.store.repository, id, due, JSON.stringify(state), now);
      const after = readSchedule(ctx.store.repository, id);
      if (before && after)
        recordStudyChange(ctx.store.repository, id, now, before, after, {
          id: 'reschedule-' + id + '-' + now,
          kind: 'fsrs',
          at: now,
        });
      changed++;
    }
  });
  return changed;
}

export function changeCardKind(ctx: LifecycleEnv, id: string, kind: 'topic' | 'material' | 'cloze') {
  if (!['topic', 'material', 'cloze'].includes(kind)) throw Error(t('卡片类型无效。'));
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  if (node.kind === kind) return node;
  ctx.store.repository.transaction(() => {
    if (node.anchor) updateNodeAnchorHighlight(ctx.store.repository, id, highlightOfKind(kind));
    const merge = node.kind === 'cloze' && kind === 'material' && node.answer.trim() !== '';
    let content = node.content,
      answer = node.answer;
    if (merge) {
      const separator = '\n\n---\n\n';
      const prefix = content + separator;
      const answerAnchors = ctx.store.repository.anchors(id).filter(entry => entry.anchor.section === 'answer');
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
      ctx.store.repository.save({ id, revision: node.revision, content, answer, documents });
      for (const { id: childId, anchor } of answerAnchors) {
        const at = locateAnchor(node.answer, anchor);
        if (at < 0) continue;
        const from = prefix.length + at;
        const next = {
          ...makeAnchor(content, from, from + anchor.quote.length, 'question'),
          highlight: anchor.highlight,
        };
        updateNodeAnchorJson(ctx.store.repository, childId, JSON.stringify(next));
      }
    }
    updateNodeKindAndStudyReady(
      ctx.store.repository,
      id,
      kind,
      studyReady(kind, content, answer),
      new Date(ctx.now()).toISOString(),
    );
    registerStudyCard(ctx, id);
    ctx.store.repository.resetStudyForKindChange(id);
  });
  ctx.clearQueues();
  ctx.cacheHub.invalidate();
  return ctx.store.repository.getNode(id);
}

function resetClozeState(ctx: LifecycleEnv, id: string, clearHistory: boolean) {
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind !== 'cloze' || !ctx.store.isNodeStudyReady(id))
    throw Error(t('请选择已填写题目和答案的检测卡。'));
  const result = ctx.store.repository.transaction(() => {
    registerStudyCard(ctx, id);
    const before = readSchedule(ctx.store.repository, id)!;
    const now = ctx.now(),
      deckId = ctx.store.getReviewDeckId(id),
      profile = ctx.pool.getProfiles().resolve(deckId);
    if (clearHistory) {
      clearCardStudyHistory(ctx.store.repository, id);
    }
    const card = { ...ctx.pool.schedulerForDeck(deckId).newCard({ now: new Date(now) }), cardId: id };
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
    writeSchedule(ctx.store.repository, id, after);
    recordStudyChange(ctx.store.repository, id, now, before, after);
    return { id, before, after };
  });
  ctx.clearQueues();
  ctx.cacheHub.invalidate();
  return result;
}

export function resetCardMemory(ctx: LifecycleEnv, id: string) {
  return resetClozeState(ctx, id, false);
}

export function clearCardMemoryHistory(ctx: LifecycleEnv, id: string) {
  resetClozeState(ctx, id, true);
  return { id };
}
