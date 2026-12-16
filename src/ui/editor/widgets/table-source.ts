/** 用 Markdown 语法树定位表格与其行列单元格区间。 */
import { parseGrid, richStart } from './table-enhanced';
import { syntaxTree } from '@codemirror/language';
import type { DecorationSet } from '@codemirror/view';
import type { EditorState, Transaction, TransactionSpec } from '@codemirror/state';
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

/** 表尾光标是虚拟段落。实际输入时才补 Markdown 要求的空行。 */
export function separateTableParagraph(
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
  let prefix = '';
  const line = state.doc.lineAt(head);
  const edge = line.length === 0 && head > 0 ? head - 1 : head;
  getDecorations(state).between(edge, edge, (_from, to, value) => {
    if (to === edge && value.spec.widget?.tableFrom !== undefined && value.spec.widget.editable)
      prefix = edge === head ? '\n\n' : '\n';
  });
  if (!prefix) return tr;
  let insert = '';
  tr.changes.iterChanges((from, to, _a, _b, text) => {
    if (from === head && to === head && text.length) insert = text.sliceString(0, 2);
  });
  if (!insert) return tr;
  prefix = prefix.slice(insert.match(/^\n*/)?.[0].length ?? 0);
  return prefix ? [tr, { changes: { from: head, insert: prefix }, sequential: true }] : tr;
}
