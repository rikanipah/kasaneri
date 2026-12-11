/** 表格结构变更：按单元格文本重写整表 / 追加新行。 */
import type { EditorState } from '@codemirror/state';
import type { SyntaxNode } from '@lezer/common';
import { tableRows } from './table-source';

/** 按列重写整表：补齐空单元格后生成新的管道语法。 */
export function columnChanges(
  state: EditorState,
  table: SyntaxNode,
  change: (cells: string[], empty: string) => void,
): { from: number; to?: number; insert: string }[] {
  const rows = tableRows(state, table);
  const delimiter = table.getChild('TableDelimiter');
  if (!rows.length || !delimiter) return [];
  const width = rows[0].cells.length;
  const rewrite = (node: SyntaxNode, cells: string[], empty: string) => {
    while (cells.length < width) cells.push(empty);
    change(cells, empty);
    return { from: node.from, to: node.to, insert: '|' + cells.join('|') + '|' };
  };
  const source = ({ cells }: (typeof rows)[number]) => cells.map(({ from, to }) => state.sliceDoc(from, to));
  const alignment = state
    .sliceDoc(delimiter.from, delimiter.to)
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|');
  return [
    rewrite(rows[0].row, source(rows[0]), ' &nbsp; '),
    rewrite(delimiter, alignment, ' --- '),
    ...rows.slice(1).map(row => rewrite(row.row, source(row), '   ')),
  ];
}

/** 追加一行：沿用末行缩进前缀生成等宽空行。 */
export function appendRow(state: EditorState, table: SyntaxNode) {
  const rows = tableRows(state, table);
  const last = rows.at(-1)!.row;
  const prefix = state.sliceDoc(state.doc.lineAt(last.from).from, last.from);
  return { from: table.to, insert: '\n' + prefix + '|' + '   |'.repeat(rows[0].cells.length) };
}
