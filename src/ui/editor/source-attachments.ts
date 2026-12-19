/** 在可编辑 Markdown 与附件对象之间切换表示，持久化和撤销仍使用对象坐标。 */
import { EditorSelection, Facet, Transaction, type EditorState, type TransactionSpec } from '@codemirror/state';
import {
  attachmentCharacter,
  documentOffset,
  projectedOffset,
  projectDocument,
  readLegacyDocument,
  type AttachmentDocument,
  type AttachmentObject,
} from '../../core/attachment-document';
import { formatAssetEmbed } from '../../core/image-occlusion';
import { attachmentField, setAttachmentObjects } from './attachments';
import { listReadingPoints, restoreReadingPointsEffect, type ReadingPointMark } from './reading-points';

export const sourceAttachments = Facet.define<boolean, boolean>({ combine: values => values[0] ?? false });

export function expanded(document: AttachmentDocument): AttachmentDocument {
  return document.objects.length ? { text: projectDocument(document), objects: [] } : document;
}

// 编辑到一半的标记和不能原样往返的参数保留为文字，不能悄悄改写。
export function packed(source: string): AttachmentDocument {
  return readLegacyDocument(source, true);
}

export function mapPointOffsets(
  points: readonly ReadingPointMark[],
  objects: readonly AttachmentObject[],
  expand: boolean,
): readonly ReadingPointMark[] {
  if (!points.length || !objects.length) return points;
  const at = (pos: number, end = false) => (expand ? projectedOffset(objects, pos) : documentOffset(objects, pos, end));
  return points.map(point => ({
    ...point,
    ranges: point.ranges.map(range => ({ start: at(range.start), end: at(range.end, true) })),
  }));
}

export function storedPoints(state: EditorState, doc?: AttachmentDocument): readonly ReadingPointMark[] {
  const points = listReadingPoints(state);
  if (!points.length || !state.facet(sourceAttachments)) return points;
  return mapPointOffsets(points, (doc ?? packed(state.doc.toString())).objects, false);
}

export function switchAttachmentMode(state: EditorState, expand: boolean): TransactionSpec {
  if (state.facet(sourceAttachments) === expand) return {};
  const objects = expand ? state.field(attachmentField) : packed(state.doc.toString()).objects;
  if (!objects.length) return {};
  let delta = 0;
  const changes = objects.map(({ at, embed }) => {
    const text = formatAssetEmbed(embed);
    const from = expand ? at : at + delta;
    delta += text.length - 1;
    return { from, to: from + (expand ? 1 : text.length), insert: expand ? text : attachmentCharacter };
  });
  const ranges = state.selection.ranges.map(range => {
    const pos = (n: number) => (expand ? projectedOffset(objects, n) : documentOffset(objects, n, n === range.to));
    return EditorSelection.range(pos(range.anchor), pos(range.head));
  });
  return {
    changes,
    selection: EditorSelection.create(ranges, state.selection.mainIndex),
    effects: [
      setAttachmentObjects.of(expand ? [] : objects),
      restoreReadingPointsEffect.of(mapPointOffsets(listReadingPoints(state), objects, expand)),
    ],
    annotations: Transaction.addToHistory.of(false),
    userEvent: 'select.attachmentMode',
  };
}
