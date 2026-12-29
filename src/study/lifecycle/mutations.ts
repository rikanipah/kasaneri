/** 卡片排程重排、类型转换与撤销事务。 */
import { t } from '../../core/i18n';
import { studyReady } from '../../core/image-occlusion';
import { todoOrigin } from '../../core/todo-cycle';
import type { Anchor, DowngradedPrerequisiteUndo, KindChangeUndoSnapshot, Material } from '../../core/model';
import { anchorSpans, documentStamp, highlightOfKind, makeAnchor } from '../../content/anchors';
import { cardDocuments } from '../../core/attachment-document';
import {
  localClearId,
  noteReviewExit,
  noteExitUndo,
  forgetTransition,
  readSchedule,
  recordMemoryEvent,
  recordPrerequisiteRelation,
  recordRelatedRelation,
  relatedSlot,
  sameSchedule,
  sameScheduleStrict,
  clearTodoExtras,
  takeTodoSnapshot,
  validateSchedule,
  writeSchedule,
} from '../../sync/op-reducers';
import {
  currentHoldEntry,
  deletePrerequisiteOverrideRow,
  deleteRelatedEdgeRow,
  insertRelatedEdgeRow,
  listDirectChildAnchorRows,
  listDirectedRelatedAnchorRows,
  listRequiredPrerequisiteOverridesForNode,
  readRelatedEdgeRow,
  resetReadingStateForPause,
  mergeReadingPoints,
  undoReadingPointMerge,
  rememberKindTodo,
  restoreKindTodo,
  restorePrerequisiteOverrideRow,
  updateNodeAnchorHighlight,
  updateNodeAnchorJson,
  updateNodeKindAndStudyReady,
  updateRelatedAnchorJson,
  updateRelatedEdgeRow,
} from '../store';
import { newReadingDueAt, registerStudyCard } from './enrollment';
import type { LifecycleEnv } from './env';

export { rescheduleCards } from './reschedule';

const mergeSeparator = '\n\n---\n\n';

function shiftAnswerAnchor(
  rawAnchor: Anchor,
  originalAnswer: string,
  mergedContent: string,
  prefixLength: number,
  highlightOverride?: Anchor['highlight'],
): Anchor | null {
  const ranges = anchorSpans(originalAnswer, rawAnchor, documentStamp(originalAnswer)).map(({ start, end }) => ({
    start: prefixLength + start,
    end: prefixLength + end,
  }));
  if (!ranges.length) return null;
  return {
    ...rawAnchor,
    ...makeAnchor(mergedContent, ranges[0].start, ranges[ranges.length - 1].end, 'question'),
    ranges,
    quote: ranges.map(r => mergedContent.slice(r.start, r.end)).join(''),
    highlight: highlightOverride ?? rawAnchor.highlight,
  };
}

export function changeCardKind(
  ctx: LifecycleEnv,
  id: string,
  kind: 'topic' | 'material' | 'cloze',
): (Material & { kindChangeUndo?: KindChangeUndoSnapshot }) | null {
  if (!['topic', 'material', 'cloze'].includes(kind)) throw Error(t('卡片类型无效。'));
  const node = ctx.store.repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  if (node.kind === kind) return node;
  const previousKind = node.kind as 'topic' | 'material' | 'cloze';
  const previousAnchorHighlight = node.anchor?.highlight ?? null;
  let undoSnapshot: KindChangeUndoSnapshot | undefined;
  ctx.store.repository.transaction(() => {
    const repo = ctx.store.repository;
    const beforeSchedule = readSchedule(repo, id);
    if (repo.ascendingTodoPriority && beforeSchedule?.hold) throw Error(t('处于留存判断的卡片不提供此操作。'));
    if (node.anchor) updateNodeAnchorHighlight(repo, id, highlightOfKind(kind));
    const leavingCloze = previousKind === 'cloze' && (kind === 'topic' || kind === 'material');
    const returning = leavingCloze && beforeSchedule?.review?.enabled && !beforeSchedule.hold;
    const priorTodo = returning && repo.ascendingTodoPriority ? takeTodoSnapshot(repo, id) : null;
    const hasAnswer = node.answer.length > 0 || Boolean(node.documents?.answer?.objects.length);
    const merge = leavingCloze && hasAnswer;
    // 保存合并正文会清空答案区锚点，降级和撤销都要用保存前的先修关系。
    const prereqs = leavingCloze ? listRequiredPrerequisiteOverridesForNode(repo, id) : [];
    let content = node.content,
      answer = node.answer;
    let mergedPrefixLength = 0;
    const movedNodeAnchors: Array<{ childId: string; beforeAnchor: string }> = [];
    const movedRelatedAnchors: Array<{ parentId: string; childId: string; beforeAnchor: string }> = [];
    let mergedContent: KindChangeUndoSnapshot['mergedContent'];
    if (merge) {
      const separator = mergeSeparator;
      const prefix = content + separator;
      mergedPrefixLength = prefix.length;
      const directAnchors = listDirectChildAnchorRows(repo, id);
      const relatedAnchors = listDirectedRelatedAnchorRows(repo, id);
      const { content: front, answer: back } = cardDocuments(content, answer, node.documents);
      const answerOffset = front.text.length + separator.length;
      mergedContent = {
        readingPointsHash: mergeReadingPoints(repo, id, answerOffset, back.text.length),
        content: node.content,
        answer: node.answer,
        documents: structuredClone(node.documents),
      };
      const documents = {
        content: {
          text: front.text + separator + back.text,
          objects: [...front.objects, ...back.objects.map(object => ({ ...object, at: object.at + answerOffset }))],
        },
        answer: { text: '', objects: [] },
      };
      content = prefix + answer;
      answer = '';
      repo.save({ id, revision: node.revision, content, answer, documents });
      for (const entry of directAnchors) {
        let parsed: Anchor;
        try {
          parsed = JSON.parse(entry.anchor) as Anchor;
        } catch {
          continue;
        }
        if (parsed.section !== 'answer') continue;
        const next = shiftAnswerAnchor(parsed, node.answer, content, mergedPrefixLength);
        if (!next) continue;
        movedNodeAnchors.push({ childId: entry.id, beforeAnchor: entry.anchor });
        updateNodeAnchorJson(repo, entry.id, JSON.stringify(next));
      }
      for (const entry of relatedAnchors) {
        let parsed: Anchor;
        try {
          parsed = JSON.parse(entry.anchor) as Anchor;
        } catch {
          continue;
        }
        if (parsed.section !== 'answer') continue;
        const next = shiftAnswerAnchor(parsed, node.answer, content, mergedPrefixLength, 'related');
        if (!next) continue;
        movedRelatedAnchors.push({
          parentId: entry.parentId,
          childId: entry.childId,
          beforeAnchor: entry.anchor,
        });
        updateRelatedAnchorJson(repo, entry.parentId, entry.childId, JSON.stringify(next));
      }
    }
    const downgradedPrerequisites: DowngradedPrerequisiteUndo[] = [];
    if (leavingCloze) {
      const originalAnchors = new Map(
        movedRelatedAnchors.map(r => [JSON.stringify([r.parentId, r.childId]), r.beforeAnchor]),
      );
      for (const row of prereqs) {
        deletePrerequisiteOverrideRow(repo, row.prerequisiteId, row.dependentId);
        recordMemoryEvent(repo, {
          scope: 'prerequisite',
          a: row.dependentId,
          b: row.prerequisiteId,
          state: 'off',
          payload: { mode: 'require' },
        });
        const { a, b, role } = relatedSlot(repo, row.dependentId, row.prerequisiteId, 'child');
        const canonicalRole = role === 'parent' ? 'parent' : 'child';
        const existing = readRelatedEdgeRow(repo, a, b);
        const oldAnchor = originalAnchors.get(JSON.stringify([a, b])) ?? existing?.anchor ?? null;
        downgradedPrerequisites.push({
          prerequisiteId: row.prerequisiteId,
          dependentId: row.dependentId,
          origin: row.origin,
          dependentAnchor: row.dependentAnchor,
          prerequisiteAnchor: row.prerequisiteAnchor,
          relatedParentId: a,
          relatedChildId: b,
          existedRelated: !!existing,
          previousRelatedRole: existing?.relatedRole ?? null,
          previousRelatedSourceId: existing?.sourceId ?? null,
          previousRelatedAnchor: oldAnchor,
        });
        let source = existing?.sourceId ?? null;
        let anchor = existing?.anchor ?? null;
        const include = (candidate: string, raw: string | null) => {
          if (!raw) return;
          const parsed = JSON.parse(raw) as Anchor;
          const next =
            merge && candidate === id && parsed.section === 'answer'
              ? shiftAnswerAnchor(parsed, node.answer, content, mergedPrefixLength, 'related')
              : { ...parsed, highlight: 'related' as const };
          if (!next) throw Error(t('无效请求。'));
          if (anchor) {
            const prior = JSON.parse(anchor) as Anchor;
            const src = candidate === id ? { content, answer } : repo.getNode(candidate);
            if (!src || candidate !== source || (prior.section ?? 'question') !== (next.section ?? 'question'))
              throw Error(t('先修与关联高亮位于不同来源，无法无损合并。请先调整高亮。'));
            const text = next.section === 'answer' ? src.answer : src.content;
            const stamp = documentStamp(text);
            const oldRanges = anchorSpans(text, prior, stamp);
            const added = anchorSpans(text, next, stamp);
            if (!oldRanges.length || !added.length) throw Error(t('无效请求。'));
            const ranges: { start: number; end: number }[] = [];
            for (const part of [...oldRanges, ...added].sort((left, right) => left.start - right.start)) {
              const last = ranges.at(-1);
              if (last && part.start <= last.end) last.end = Math.max(last.end, part.end);
              else ranges.push({ ...part });
            }
            anchor = JSON.stringify({
              ...prior,
              ...makeAnchor(text, ranges[0].start, ranges[ranges.length - 1].end, next.section),
              ranges,
              highlight: 'related',
              quote: ranges.map(r => text.slice(r.start, r.end)).join(''),
            });
          } else {
            source = candidate;
            anchor = JSON.stringify(next);
          }
        };
        include(row.dependentId, row.dependentAnchor);
        include(row.prerequisiteId, row.prerequisiteAnchor);
        if (!existing) insertRelatedEdgeRow(repo, a, b, source, anchor, canonicalRole);
        else if (existing.relatedRole === null || existing.anchor !== anchor)
          updateRelatedEdgeRow(repo, a, b, source, anchor, existing.relatedRole ?? canonicalRole);
        else continue;
        recordRelatedRelation(repo, a, b);
      }
    }
    updateNodeKindAndStudyReady(repo, id, kind, studyReady(kind), new Date(ctx.now()).toISOString());
    registerStudyCard(ctx, id);
    repo.resetStudyForKindChange(id);
    let todoTransitionId: string | undefined;
    if (returning) {
      const settings = ctx.pool.getSettings();
      resetReadingStateForPause(repo, id, newReadingDueAt(ctx.now(), settings));
      if (priorTodo) {
        clearTodoExtras(repo, id);
        const origin = todoOrigin(settings);
        repo.setSetting('todoOrigin:' + id, origin);
        noteReviewExit(repo, id, beforeSchedule!, priorTodo, origin);
        todoTransitionId = rememberKindTodo(repo, id, priorTodo, takeTodoSnapshot(repo, id));
      }
    }
    if (repo.ascendingTodoPriority && !priorTodo && (leavingCloze || kind === 'cloze')) forgetTransition(repo, id);
    const afterNode = repo.getNode(id);
    if (afterNode) {
      undoSnapshot = {
        id,
        previousKind,
        afterKind: kind,
        afterRevision: afterNode.revision,
        previousAnchorHighlight,
        ...(mergedContent ? { mergedContent } : {}),
        movedNodeAnchors,
        movedRelatedAnchors,
        downgradedPrerequisites,
        beforeSchedule,
        afterSchedule: readSchedule(repo, id),
        ...(todoTransitionId ? { todoTransitionId } : {}),
        clearEventId: localClearId(repo, id),
        holdEventId: beforeSchedule?.hold ? currentHoldEntry(repo, id)?.event_id : undefined,
      };
    }
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
  const updated = ctx.store.repository.getNode(id);
  return updated && undoSnapshot ? { ...updated, kindChangeUndo: undoSnapshot } : updated;
}

export function undoCardKindChange(ctx: LifecycleEnv, undo: KindChangeUndoSnapshot): Material | null {
  if (
    !undo ||
    typeof undo.id !== 'string' ||
    !['topic', 'material', 'cloze'].includes(undo.previousKind) ||
    !['topic', 'material', 'cloze'].includes(undo.afterKind) ||
    !Number.isInteger(undo.afterRevision)
  ) {
    throw Error(t('卡片已变化，无法撤销这次转换。'));
  }
  ctx.store.repository.transaction(() => {
    const repo = ctx.store.repository;
    if ((undo.clearEventId ?? null) !== localClearId(repo, undo.id))
      throw Error(t('卡片已清除算法数据，旧请求已失效。'));
    const card = repo.getNode(undo.id);
    if (!card || card.kind !== undo.afterKind || card.revision !== undo.afterRevision) {
      throw Error(t('卡片已变化，无法撤销这次转换。'));
    }
    // 留存判断与搁置不递增卡片版本，恢复前还须核对改型后的排程。
    const current = readSchedule(repo, undo.id);
    if (!current || !undo.afterSchedule || !sameSchedule(current, validateSchedule(undo.afterSchedule))) {
      throw Error(t('卡片已变化，无法撤销这次转换。'));
    }
    // 取消后再次加入留存，开关和排程可能相同，但原转换已不属于本次留存。
    if (current.hold && (!undo.holdEventId || currentHoldEntry(repo, undo.id)?.event_id !== undo.holdEventId)) {
      throw Error(t('卡片已变化，无法撤销这次转换。'));
    }
    const before = undo.beforeSchedule ? validateSchedule(undo.beforeSchedule) : null;
    if (repo.ascendingTodoPriority && undo.previousKind === 'cloze' && before?.review?.enabled && !before.hold) {
      if (
        typeof undo.todoTransitionId !== 'string' ||
        !sameScheduleStrict(current, validateSchedule(undo.afterSchedule))
      )
        throw Error(t('卡片已变化，无法撤销这次转换。'));
      restoreKindTodo(repo, undo.id, undo.todoTransitionId, takeTodoSnapshot(repo, undo.id));
      noteExitUndo(repo, undo.id);
    }
    let content = card.content;
    let answer = card.answer;
    if (undo.mergedContent) {
      content = undo.mergedContent.content;
      answer = undo.mergedContent.answer;
      const original = cardDocuments(content, answer, undo.mergedContent.documents as Material['documents']);
      undoReadingPointMerge(
        repo,
        undo.id,
        original.content.text.length + mergeSeparator.length,
        original.answer.text.length,
        undo.mergedContent.readingPointsHash,
      );
      repo.save({
        id: undo.id,
        revision: card.revision,
        content,
        answer,
        documents: undo.mergedContent.documents as Material['documents'],
      });
    }
    for (const entry of undo.movedNodeAnchors || []) {
      updateNodeAnchorJson(repo, entry.childId, entry.beforeAnchor);
    }
    for (const entry of undo.movedRelatedAnchors || []) {
      updateRelatedAnchorJson(repo, entry.parentId, entry.childId, entry.beforeAnchor);
    }
    if (undo.previousAnchorHighlight) {
      updateNodeAnchorHighlight(repo, undo.id, undo.previousAnchorHighlight);
    }
    updateNodeKindAndStudyReady(
      repo,
      undo.id,
      undo.previousKind,
      studyReady(undo.previousKind),
      new Date(ctx.now()).toISOString(),
    );
    if (before) writeSchedule(repo, undo.id, before);
    for (const item of undo.downgradedPrerequisites || []) {
      restorePrerequisiteOverrideRow(repo, {
        prerequisiteId: item.prerequisiteId,
        dependentId: item.dependentId,
        origin: item.origin,
        dependentAnchor: item.dependentAnchor,
        prerequisiteAnchor: item.prerequisiteAnchor,
      });
      recordPrerequisiteRelation(repo, item.dependentId, item.prerequisiteId);
      if (!item.existedRelated) {
        const deleted = deleteRelatedEdgeRow(repo, item.relatedParentId, item.relatedChildId);
        if (deleted) {
          recordMemoryEvent(repo, {
            scope: 'relation',
            a: item.relatedParentId,
            b: item.relatedChildId,
            state: 'off',
            payload: { kind: 'related' },
          });
        }
      } else {
        updateRelatedEdgeRow(
          repo,
          item.relatedParentId,
          item.relatedChildId,
          item.previousRelatedSourceId,
          item.previousRelatedAnchor,
          item.previousRelatedRole,
        );
        recordRelatedRelation(repo, item.relatedParentId, item.relatedChildId);
      }
    }
  });
  ctx.cacheHub.bus.emit('queue');
  ctx.cacheHub.invalidate();
  return ctx.store.repository.getNode(undo.id);
}
