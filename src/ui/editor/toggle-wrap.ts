/** 源码模式语法包裹切换：包裹/剥除/插入三种动作。 */
import { EditorView } from '@codemirror/view';
import { isolateHistory } from '@codemirror/commands';

/** 包裹/取消包裹语法标记（源码模式工具栏用）。 */
export function toggleWrap(view: EditorView, marker: string): void {
  if (view.state.readOnly) return;
  const { from, to } = view.state.selection.main;
  const doc = view.state.doc.toString();
  if (from === to) {
    insertWrap(view, marker, marker, from + marker.length);
    return;
  }
  const selected = doc.slice(from, to);
  const outsideBefore = doc.slice(Math.max(0, from - marker.length), from),
    outsideAfter = doc.slice(to, to + marker.length);
  if (outsideBefore === marker && outsideAfter === marker) {
    view.dispatch({
      changes: [
        { from: from - marker.length, to: from, insert: '' },
        { from: to, to: to + marker.length, insert: '' },
      ],
      selection: { anchor: from - marker.length, head: to - marker.length },
      userEvent: 'input.format',
      annotations: isolateHistory.of('full'),
    });
    view.focus();
    return;
  }
  if (selected.length >= marker.length * 2 && selected.startsWith(marker) && selected.endsWith(marker)) {
    const inner = selected.slice(marker.length, -marker.length);
    view.dispatch({
      changes: [
        { from, to: from + marker.length },
        { from: to - marker.length, to },
      ],
      selection: { anchor: from, head: from + inner.length },
      userEvent: 'input.format',
      annotations: isolateHistory.of('full'),
    });
    view.focus();
    return;
  }
  insertWrap(view, marker, marker, from + marker.length, to + marker.length);
}

/** 插入开闭标记并把光标放在中间。 */
function insertWrap(view: EditorView, open: string, close: string, anchor: number, head?: number): void {
  view.dispatch({
    changes: [
      { from: anchor - (head === undefined ? open.length : 0), insert: open },
      { from: head ?? anchor, insert: close },
    ],
    selection: { anchor, head },
    userEvent: 'input.format',
    annotations: isolateHistory.of('full'),
  });
  view.focus();
}
