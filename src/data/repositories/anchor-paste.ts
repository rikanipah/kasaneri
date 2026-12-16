/** 高亮跨卡复制粘贴与撤销逻辑。 */
import { anchorPair } from '../../sync/op-reducers';
import { t } from '../../core/i18n';
import { locateAnchor, makeAnchor } from '../../content/anchors';
import {
  projectDocument,
  projectedOffset,
  validAttachmentDocument,
  type AttachmentDocument,
} from '../../core/attachment-document';
import type {
  Anchor,
  HighlightAnchorChange,
  HighlightPasteInput,
  HighlightPasteResult,
  HighlightPasteUndo,
  Material,
  SaveInput,
} from '../../core/model';
import type { SqlCore } from '../connection';

export type AnchorHost = {
  sql: SqlCore;
  getNode(id: string): Material | null;
  save(input: SaveInput): { revision: number };
  move(
    id: string,
    parentId: string | null,
    restore?: { expectedParentId: string | null },
    peerId?: string,
    allowCardParent?: boolean,
  ): void;
};

export interface AnchorPasteOps {
  host: AnchorHost;
  highlightAnchors(sourceId: string, section: 'question' | 'answer'): Map<string, string>;
  directedAnchors(sourceId: string, section: 'question' | 'answer'): Map<string, string>;
  saveEditedDocument(target: Material, key: 'content' | 'answer', document: AttachmentDocument): number;
  publishDirectedAnchor(sourceId: string, targetId: string): void;
  writeHighlightSource(id: string, sourceId: string, anchor: Anchor): void;
}

function changedAnchors(before: Map<string, string>, after: Map<string, string>): HighlightAnchorChange[] {
  return [...before].flatMap(([id, original]) => {
    const current = after.get(id) ?? null;
    return original === current ? [] : [{ id, before: original, after: current }];
  });
}

export function pasteHighlightOp(ops: AnchorPasteOps, input: HighlightPasteInput): HighlightPasteResult {
  return ops.host.sql.transaction(() => {
    const child = ops.host.getNode(input.childId),
      source = ops.host.getNode(input.sourceId),
      target = ops.host.getNode(input.targetId);
    const previousAnchor = child?.anchor;
    const sourceKey = input.sourceSection === 'answer' ? 'answer' : 'content',
      key = input.section === 'answer' ? 'answer' : 'content';
    const before = target?.documents?.[key];
    if (
      !child ||
      !previousAnchor ||
      !source ||
      child.sourceId !== source.id ||
      source.id === target?.id ||
      (previousAnchor.section ?? 'question') !== input.sourceSection ||
      locateAnchor(source[sourceKey], previousAnchor) < 0 ||
      !validAttachmentDocument(input.document) ||
      projectDocument(input.document).trim() !== previousAnchor.quote.trim()
    )
      throw Error(t('原高亮已变化，请重新复制。'));
    if (
      !target?.documents ||
      !before ||
      target.kind === 'folder' ||
      target.revision !== input.targetRevision ||
      JSON.stringify(before) !== JSON.stringify(input.expectedDocument) ||
      !Number.isInteger(input.from) ||
      !Number.isInteger(input.to) ||
      input.from < 0 ||
      input.to < input.from ||
      input.to > before.text.length
    )
      throw Error(t('目标正文已变化，请重新粘贴。'));
    const { from, to, document } = input,
      delta = document.text.length - (to - from);
    const after = {
      text: before.text.slice(0, from) + document.text + before.text.slice(to),
      objects: [
        ...before.objects.filter(object => object.at < from),
        ...document.objects.map(object => ({ ...object, at: object.at + from })),
        ...before.objects.filter(object => object.at >= to).map(object => ({ ...object, at: object.at + delta })),
      ],
    };
    const start = projectedOffset(before.objects, from),
      end = start + projectDocument(document).length;
    const anchor = {
      ...makeAnchor(projectDocument(after), start, end, input.section),
      highlight: previousAnchor.highlight,
    };
    const affected = ops.highlightAnchors(target.id, input.section);
    const directed = ops.directedAnchors(target.id, input.section);
    const revision = ops.saveEditedDocument(target, key, after);
    const changes = changedAnchors(affected, ops.highlightAnchors(target.id, input.section));
    const directedChanges = changedAnchors(directed, ops.directedAnchors(target.id, input.section));
    for (const change of directedChanges) ops.publishDirectedAnchor(target.id, change.id);
    ops.host.move(child.id, target.id, undefined, undefined, true);
    ops.writeHighlightSource(child.id, target.id, anchor);
    return {
      revision,
      document: after,
      undo: {
        childId: child.id,
        sourceId: source.id,
        previousParentId: child.parentId,
        previousAnchor,
        targetId: target.id,
        section: input.section,
        before,
        after,
        anchor,
        changes,
        directedChanges,
      },
    };
  });
}

export function undoHighlightPasteOp(
  ops: AnchorPasteOps,
  undo: HighlightPasteUndo,
): { revision: number; document: AttachmentDocument } {
  return ops.host.sql.transaction(() => {
    const target = ops.host.getNode(undo.targetId),
      child = ops.host.getNode(undo.childId),
      source = ops.host.getNode(undo.sourceId);
    const key = undo.section === 'answer' ? 'answer' : 'content';
    if (
      !target?.documents ||
      !child ||
      !source ||
      child.parentId !== target.id ||
      child.sourceId !== target.id ||
      JSON.stringify(child.anchor) !== JSON.stringify(undo.anchor) ||
      JSON.stringify(target.documents[key]) !== JSON.stringify(undo.after)
    )
      throw Error(t('高亮或目标正文已变化，无法撤销这次移动。'));
    const oldText = undo.previousAnchor.section === 'answer' ? source.answer : source.content;
    const at = locateAnchor(oldText, undo.previousAnchor);
    const current = ops.highlightAnchors(target.id, undo.section);
    const originalAnchors = undo.changes.map(change => ({ change, node: ops.host.getNode(change.id) }));
    const directedRow = ops.host.sql.query(
      "SELECT anchor FROM card_relations WHERE kind='related' AND parent_id=? AND child_id=? AND source_id=?",
    );
    if (
      at < 0 ||
      originalAnchors.some(
        ({ change, node }) =>
          !node ||
          (node.sourceId ?? node.parentId) !== target.id ||
          (current.get(change.id) ?? null) !== change.after ||
          (change.after === null && node.anchor !== null),
      ) ||
      undo.directedChanges.some(
        change =>
          !ops.host.getNode(change.id) ||
          directedRow.get(...anchorPair(ops.host.sql, target.id, change.id), target.id)?.anchor !== change.after,
      )
    )
      throw Error(t('高亮或目标正文已变化，无法撤销这次移动。'));
    ops.host.move(child.id, undo.previousParentId, { expectedParentId: target.id });
    ops.writeHighlightSource(child.id, source.id, {
      ...undo.previousAnchor,
      ...makeAnchor(oldText, at, at + undo.previousAnchor.quote.length, undo.previousAnchor.section),
    });
    const revision = ops.saveEditedDocument(target, key, undo.before);
    for (const { change } of originalAnchors)
      ops.host.sql.query('UPDATE nodes SET anchor=? WHERE id=?').run(change.before, change.id);
    for (const change of undo.directedChanges) {
      ops.host.sql
        .query("UPDATE card_relations SET anchor=? WHERE kind='related' AND parent_id=? AND child_id=? AND source_id=?")
        .run(change.before, ...anchorPair(ops.host.sql, target.id, change.id), target.id);
      ops.publishDirectedAnchor(target.id, change.id);
    }
    return { revision, document: undo.before };
  });
}
