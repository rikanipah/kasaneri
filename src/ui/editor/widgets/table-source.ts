/** 用 Markdown 语法树定位表格与其行列单元格区间。 */
import { blockParagraphPosition } from '../block-paragraph';
import { parseGrid, richStart } from './table-enhanced';
import { syntaxTree } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';
import { EditorSelection, type EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

// 与大表语法降级的连续行数边界对齐，计入表头和分隔行。
export const EDITABLE_TABLE_LINES = 400;

/** 从 pos 向两侧上溯语法树，返回所在 Table 节点（无则 null）。 */
export function tableAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Table') return node;
      if (
        node.name === 'HTMLBlock' &&
        state.sliceDoc(node.from, node.from + richStart.length) === richStart &&
        parseGrid(state.sliceDoc(node.from, node.to))
      )
        return node;
    }
  }
  return null;
}

/** 表格行的单元格区间：剥离行首/行尾分隔符并换算光标位置。 */
export function tableRows(state: EditorState, table: SyntaxNode) {
  if (table.name === 'HTMLBlock') {
    const grid = parseGrid(state.sliceDoc(table.from, table.to));
    return (grid ?? []).map(row => ({
      row: table,
      cells: row.map(cell => ({
        from: table.from + (cell?.start ?? 0),
        to: table.from + (cell?.end ?? 0),
        caret: table.from + (cell?.start ?? 0),
      })),
    }));
  }
  return [...table.getChildren('TableHeader'), ...table.getChildren('TableRow')].map(row => {
    const separators = row.getChildren('TableDelimiter');
    const leading = separators[0]?.from === row.from ? separators.shift() : undefined;
    const trailing = separators.at(-1)?.to === row.to ? separators.pop() : undefined;
    let from = leading?.to ?? row.from;
    const cells = [...separators, { from: trailing?.from ?? row.to, to: row.to }].map(separator => {
      const to = separator.from;
      const nonSpace = state.sliceDoc(from, to).search(/\S/);
      const cell = { from, to, caret: nonSpace < 0 ? Math.min(from + 1, to) : from + nonSpace };
      from = separator.to;
      return cell;
    });
    return { row, cells };
  });
}

export function focusTableParagraph(view: EditorView, table: SyntaxNode, side: -1 | 1): void {
  const edge = side < 0 ? table.from : table.to;
  const pos = blockParagraphPosition(view.state, edge, side);
  view.dispatch({ selection: EditorSelection.cursor(pos, side), scrollIntoView: true });
  view.focus();
}
