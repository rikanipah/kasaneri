/** 源码模式语法包裹切换：包裹/剥除/插入三种动作。 */
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import { EditorView } from '@codemirror/view';
import { isolateHistory } from '@codemirror/commands';

/** 包裹/取消包裹语法标记（源码模式工具栏用）。 */
export function toggleWrap(view: EditorView, marker: string, close = marker): void {
  if (view.state.readOnly) return;
  const { from, to } = view.state.selection.main;
  if (view.state.doc.lineAt(from).number !== view.state.doc.lineAt(to).number) {
    toggleParagraphs(view, marker);
    return;
  }
  const doc = view.state.doc.toString();
  if (from === to) {
    insertWrap(view, marker, close, from);
    return;
  }
  const selected = doc.slice(from, to);
  // Home/End 可能只选中成对 HTML 标记的一端。
  if (marker !== close) {
    const left = doc.slice(Math.max(0, from - marker.length), from) === marker;
    const right = doc.slice(to, to + close.length) === close;
    if (
      left !== right &&
      (left ? selected.endsWith(close) : selected.startsWith(marker)) &&
      selected.length > (left ? close.length : marker.length)
    ) {
      const start = left ? from - marker.length : from;
      const end = right ? to + close.length : to;
      view.dispatch({
        changes: [
          { from: start, to: start + marker.length },
          { from: end - close.length, to: end },
        ],
        selection: { anchor: start, head: end - marker.length - close.length },
        userEvent: 'input.format',
        annotations: isolateHistory.of('full'),
      });
      view.focus();
      return;
    }
  }
  const outsideBefore = doc.slice(Math.max(0, from - marker.length), from),
    outsideAfter = doc.slice(to, to + close.length);
  if (outsideBefore === marker && outsideAfter === close) {
    view.dispatch({
      changes: [
        { from: from - marker.length, to: from, insert: '' },
        { from: to, to: to + close.length, insert: '' },
      ],
      selection: { anchor: from - marker.length, head: to - marker.length },
      userEvent: 'input.format',
      annotations: isolateHistory.of('full'),
    });
    view.focus();
    return;
  }
  if (selected.length >= marker.length + close.length && selected.startsWith(marker) && selected.endsWith(close)) {
    const inner = selected.slice(marker.length, -close.length);
    view.dispatch({
      changes: [
        { from, to: from + marker.length },
        { from: to - close.length, to },
      ],
      selection: { anchor: from, head: from + inner.length },
      userEvent: 'input.format',
      annotations: isolateHistory.of('full'),
    });
    view.focus();
    return;
  }
  insertWrap(view, marker, close, from, to);
}

/** 在 [from, to] 两侧插入开闭标记；选区整体包裹后仍保持选中原文本，空选区把光标留在中间。 */
function insertWrap(view: EditorView, open: string, close: string, from: number, to: number = from): void {
  view.dispatch({
    changes: [
      { from, insert: open },
      { from: to, insert: close },
    ],
    selection: { anchor: from + open.length, head: to + open.length },
    userEvent: 'input.format',
    annotations: isolateHistory.of('full'),
  });
  view.focus();
}

/** 跨块格式仅处理正文、列表与引用中的纯文本段落，保留块标记和复杂行内结构。 */
function toggleParagraphs(view: EditorView, marker: string) {
  const { state } = view;
  const { from, to } = state.selection.main;
  if (!syntaxTreeAvailable(state, to)) return;
  const ranges: { start: number; end: number; wrapped: boolean }[] = [];
  syntaxTree(state).iterate({
    from,
    to,
    enter(ref) {
      if (['Document', 'Blockquote', 'OrderedList', 'BulletList', 'ListItem'].includes(ref.name)) return;
      if (ref.name !== 'Paragraph' || ref.to <= from || ref.from >= to) return false;
      const paragraph = ref.node;
      const child = paragraph.getChild(marker === '**' ? 'StrongEmphasis' : 'Emphasis');
      if (!child && paragraph.firstChild) return false;
      const wrapped = !!child;
      if (
        child &&
        (child.prevSibling ||
          child.nextSibling ||
          child.firstChild?.nextSibling?.from !== child.lastChild?.from ||
          state.sliceDoc(child.from, child.from + marker.length) !== marker)
      )
        return false;
      if (
        child &&
        (from > child.from + marker.length ||
          to < child.to - marker.length ||
          state.sliceDoc(Math.max(from, ref.from), child.from).trim() ||
          state.sliceDoc(child.to, Math.min(to, ref.to)).trim())
      )
        return false;
      const pad = wrapped ? marker.length : 0;
      const left = child ? child.from + pad : Math.max(from, ref.from);
      const right = child ? child.to - pad : Math.min(to, ref.to);
      if (right <= left) return false;
      const text = state.sliceDoc(left, right);
      if (!text.trim() || /[<>*\\]/.test(text)) return false;
      ranges.push({
        start: left + text.length - text.trimStart().length,
        end: right - text.length + text.trimEnd().length,
        wrapped,
      });
      return false;
    },
  });
  if (!ranges.length) return;
  const remove = ranges.every(range => range.wrapped);
  const changes = ranges
    .filter(range => range.wrapped === remove)
    .flatMap(({ start, end }) => [
      { from: start - (remove ? marker.length : 0), to: start, insert: remove ? '' : marker },
      { from: end, to: end + (remove ? marker.length : 0), insert: remove ? '' : marker },
    ]);
  view.dispatch({ changes, userEvent: 'input.format', annotations: isolateHistory.of('full') });
  view.focus();
}
