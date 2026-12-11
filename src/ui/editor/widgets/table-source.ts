/** 用 Markdown 语法树定位表格与其行列单元格区间。 */
import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';

/** 从 pos 向两侧上溯语法树，返回所在 Table 节点（无则 null）。 */
export function tableAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Table') return node;
    }
  }
  return null;
}

/** 表格行的单元格区间：剥离行首/行尾分隔符并换算光标位置。 */
export function tableRows(state: EditorState, table: SyntaxNode) {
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
