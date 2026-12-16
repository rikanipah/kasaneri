/** 文档快照恢复：前缀 diff 最小化改动 + 滚动锚定 + 失败回退 setState。 */
import { ChangeSet, Transaction } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { AttachmentDocument } from '../../core/attachment-document';
import { restoreReadingPointsEffect, type ReadingPointMark } from './reading-points';
import { setAttachmentObjects } from './attachments';

/** 恢复附件文档：前缀/后缀 diff 只改差异段，滚动位置随之映射，历史不入栈。 */
export function restoreDocument(
  view: EditorView,
  document: AttachmentDocument,
  caret?: number,
  points?: readonly ReadingPointMark[],
): void {
  const state = view.state,
    before = state.doc.toString(),
    after = document.text;
  let from = 0,
    end = 0;
  while (from < before.length && from < after.length && before[from] === after[from]) from++;
  while (
    end < before.length - from &&
    end < after.length - from &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  )
    end++;
  const change = ChangeSet.of(
    { from, to: before.length - end, insert: after.slice(from, after.length - end) },
    before.length,
  );
  const snapshot = view.scrollSnapshot();
  const scroll = snapshot.value.range.to <= change.length ? snapshot.map(change) : undefined;
  const transaction = state.update({
    changes: change,
    selection: caret === undefined ? state.selection.map(change) : { anchor: caret },
    effects: [
      setAttachmentObjects.of(document.objects),
      ...(scroll ? [scroll] : []),
      ...(points ? [restoreReadingPointsEffect.of(points)] : []),
    ],
    annotations: Transaction.addToHistory.of(false),
    userEvent: 'undo.workspace',
  });

  if (!scroll) {
    view.setState(transaction.state);
    return;
  }
  try {
    view.dispatch(transaction);
  } catch (error) {
    if (!(error instanceof RangeError) || !/is out of range for changeset of length/.test(error.message)) throw error;
    view.setState(transaction.state);
  }
}
