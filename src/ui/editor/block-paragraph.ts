/** 独占一行的附件和表格共用正文落点，行内附件不参与。 */
import type { DecorationSet } from '@codemirror/view';
import type { EditorState, Transaction, TransactionSpec } from '@codemirror/state';

/** 优先复用相邻的空行，否则使用块替换边界上的虚拟正文行。 */
export function blockParagraphPosition(state: EditorState, edge: number, side: -1 | 1): number {
  const adjacent = edge + side;
  return adjacent >= 0 && adjacent <= state.doc.length && !state.doc.lineAt(adjacent).length ? adjacent : edge;
}

/** 方向键只定位；实际输入时才补 Markdown 要求的分隔空行。 */
export function separateBlockParagraph(
  tr: Transaction,
  getDecorations: (state: EditorState) => DecorationSet,
): TransactionSpec | readonly TransactionSpec[] {
  if (!tr.docChanged) return tr;
  const state = tr.startState;
  const { head, empty } = state.selection.main;
  if (!empty || state.selection.ranges.length !== 1 || state.readOnly) return tr;
  // 方向键跳过整块时，CodeMirror 的默认删除也会整块跳过。必须明确选中才能删除整表。
  if (tr.isUserEvent('delete')) {
    let blocked = false;
    tr.changes.iterChangedRanges((start, end) => {
      getDecorations(state).between(start, end, (from, to, value) => {
        if (value.spec.widget?.tableFrom !== undefined && value.spec.widget.editable && from >= start && to <= end)
          blocked = true;
      });
    });
    return blocked ? [] : tr;
  }
  if (!tr.isUserEvent('input.type') && !tr.isUserEvent('input.paste')) return tr;
  let prefix = '',
    suffix = '';
  const adjacent = !state.doc.lineAt(head).length ? 1 : 0;
  const left = Math.max(0, head - adjacent);
  const right = Math.min(state.doc.length, head + adjacent);
  getDecorations(state).between(left, right, (from, to, value) => {
    const widget = value.spec.widget;
    if (!widget?.editable) return;
    // 媒体只需一处换行即可保持独立。已有空行输入时不再插入换行。
    if (widget.type === 'media') {
      if (to === head) prefix = '\n';
      if (from === head) suffix = '\n';
      return;
    }
    if (widget.tableFrom === undefined) return;
    if (to === head || to === head - adjacent) prefix = to === head ? '\n\n' : '\n';
    if (from === head || from === head + adjacent) suffix = from === head ? '\n\n' : '\n';
  });
  if (!prefix && !suffix) return tr;
  let start = -1,
    end = -1;
  tr.changes.iterChanges((from, to, a, b, text) => {
    if (from !== head || to !== head || !text.length) return;
    start = a;
    end = b;
    prefix = prefix.slice(text.sliceString(0, 2).match(/^\n*/)?.[0].length ?? 0);
    suffix = suffix.slice(text.sliceString(Math.max(0, text.length - 2)).match(/\n*$/)?.[0].length ?? 0);
  });
  if (start < 0 || (!prefix && !suffix)) return tr;
  const changes = [
    { from: start, insert: prefix },
    { from: end, insert: suffix },
  ];
  return [tr, { changes, selection: { anchor: end + prefix.length }, sequential: true }];
}
