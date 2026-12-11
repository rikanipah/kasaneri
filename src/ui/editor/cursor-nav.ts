/** 公式围栏进出与跨行光标移动的纯导航命令。 */
import { EditorSelection } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { DecorationSet } from '@codemirror/view';
import { escapeFormula } from './core-setup';
import { RichWidget } from './widgets';

/** 离开当前公式选区：光标跳到公式结束围栏之后。 */
export function leaveFormula(view: EditorView, decorationsList: DecorationSet[]): boolean {
  const range = view.state.selection.main;
  let end: number | undefined;
  for (const decorations of decorationsList) {
    decorations.between(range.from, range.to, (from, to, { spec }) => {
      if (spec.class !== 'math-source' || range.from < from || range.to > to) return;
      const start = view.state.sliceDoc(from, from + 2);
      const fence = start === '$$' || start.startsWith('\\') ? 2 : 1;
      if (range.from !== from + fence || range.to !== to - fence) return;
      end = to;
      return false;
    });
    if (end !== undefined) break;
  }
  if (end === undefined) return false;
  view.dispatch({ selection: { anchor: end }, effects: escapeFormula.of(end), userEvent: 'select.formula' });
  return true;
}

/** 跨行光标移动：跳过富媒体公式挂件，落到真实文本行边界。 */
export function moveVerticalCursor(view: EditorView, decorationsList: DecorationSet[], forward: boolean): boolean {
  const { selection } = view.state;
  const current = selection.main;
  if (view.state.readOnly || selection.ranges.length !== 1 || !current.empty) return false;
  let next = view.moveVertically(current, forward);
  if (next.head === current.head) next = view.moveToLineBoundary(current, forward);
  for (const decorations of decorationsList) {
    let adjusted = false;
    decorations.between(next.head, next.head, (from, to, { spec }) => {
      if (
        spec.widget instanceof RichWidget &&
        spec.widget.math &&
        next.head > from &&
        next.head <= to &&
        (current.head < from || current.head > to)
      ) {
        next = EditorSelection.cursor(from, 1, undefined, next.goalColumn);
        adjusted = true;
        return false;
      }
    });
    if (adjusted) break;
  }
  const moved = EditorSelection.create([next]);
  if (moved.eq(selection, true)) return false;
  view.dispatch({ selection: moved, scrollIntoView: true, userEvent: 'select' });
  return true;
}
