/** 表格右键菜单：行/列增删、对齐与按列排序。 */
import { t } from '../../../core/i18n';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { positionMenu } from '../../primitives';
import { tableRows } from './table-source';
import { columnChanges } from './table-column';
import { openTableCell, renderTable } from './table';

/** 在 (rowIndex, column) 单元格上弹出表格操作菜单。 */
export function showTableMenu(
  view: EditorView,
  table: SyntaxNode,
  rowIndex: number,
  column: number,
  event: MouseEvent,
  offsets?: [number, number],
) {
  const state = view.state;
  const rows = tableRows(state, table);
  const width = rows[0]?.cells.length ?? 0;
  const delimiter = table.getChild('TableDelimiter');
  if (!width || !delimiter || !rows[rowIndex] || column >= width) return;
  const menu = document.getElementById('context-menu')!;
  menu.replaceChildren();
  menu.classList.remove('has-tones');
  const rowPrefix = (row: SyntaxNode) => state.sliceDoc(state.doc.lineAt(row.from).from, row.from);
  const blankRow = '|' + '   |'.repeat(width);
  const option = (
    label: string,
    changes: () => { from: number; to?: number; insert: string }[],
    focus?: [number, number],
    restore = false,
  ) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = t(label);
    button.setAttribute('role', 'menuitem');
    button.onmousedown = event => event.preventDefault();
    button.onclick = () => {
      menu.hidden = true;
      if (view.state.doc !== state.doc || view.state.readOnly) return;
      view.dispatch({ changes: changes(), userEvent: 'input.table', annotations: isolateHistory.of('full') });
      if (!focus) return;
      openTableCell(view, table.from, ...focus, undefined, 'start');
      const cell = renderTable(view, table.from)?.querySelector('table')?.rows[focus[0]]?.cells[focus[1]];
      if (restore && cell && offsets) {
        const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
        const range = document.createRange();
        let offset = 0,
          startSet = false;
        while (walker.nextNode()) {
          const node = walker.currentNode,
            length = node.textContent?.length ?? 0;
          if (!startSet && offset + length >= offsets[0]) {
            range.setStart(node, offsets[0] - offset);
            startSet = true;
          }
          if (startSet && offset + length >= offsets[1]) {
            range.setEnd(node, offsets[1] - offset);
            window.getSelection()?.removeAllRanges();
            window.getSelection()?.addRange(range);
            break;
          }
          offset += length;
        }
      }
    };
    menu.append(button);
  };
  const row = rows[rowIndex].row;
  if (rowIndex > 0) {
    option('上方插入行', () => [{ from: row.from, insert: blankRow + '\n' + rowPrefix(row) }], [rowIndex, column]);
    option('删除该行', () => [{ from: state.doc.lineAt(row.from).from - 1, to: row.to, insert: '' }]);
  }
  const above = rowIndex === 0 ? delimiter : row;
  option('下方插入行', () => [{ from: above.to, insert: '\n' + rowPrefix(above) + blankRow }], [rowIndex + 1, column]);

  const alignment = state
    .sliceDoc(delimiter.from, delimiter.to)
    .trim()
    .replace(/^\||\|$/g, '')
    .split('|');
  const replaceColumns = (change: (cells: string[], marker: string) => void) => columnChanges(state, table, change);
  option('左侧插入列', () => replaceColumns((cells, blank) => cells.splice(column, 0, blank)), [rowIndex, column]);
  option('右侧插入列', () => replaceColumns((cells, blank) => cells.splice(column + 1, 0, blank)), [
    rowIndex,
    column + 1,
  ]);
  if (width > 1) option('删除该列', () => replaceColumns(cells => cells.splice(column, 1)));
  for (const [label, marker] of [
    ['该列左对齐', ':---'],
    ['该列居中对齐', ':---:'],
    ['该列右对齐', '---:'],
  ]) {
    option(
      label,
      () => {
        const cells = [...alignment];
        cells[column] = ' ' + marker + ' ';
        return [{ from: delimiter.from, to: delimiter.to, insert: '|' + cells.join('|') + '|' }];
      },
      [rowIndex, column],
      true,
    );
  }
  const rendered = renderTable(view, table.from)?.querySelector('table');
  const collator = new Intl.Collator(document.documentElement.lang || undefined, {
    numeric: true,
    sensitivity: 'base',
  });
  for (const [label, direction] of [
    ['按列升序', 1],
    ['按列降序', -1],
  ] as const)
    option(label, () => {
      const body = rows.slice(1);
      const entries = body
        .map(({ row, cells }, i) => ({
          text: state.sliceDoc(row.from, row.to),
          key:
            rendered?.rows[i + 1]?.cells[column]?.innerText.trim() ??
            (cells[column] ? state.sliceDoc(cells[column].from, cells[column].to).trim() : ''),
        }))
        .sort((a, b) =>
          !a.key || !b.key ? Number(!a.key) - Number(!b.key) : direction * collator.compare(a.key, b.key),
        );
      return body.flatMap(({ row }, i) =>
        entries[i].text === state.sliceDoc(row.from, row.to)
          ? []
          : [{ from: row.from, to: row.to, insert: entries[i].text }],
      );
    });
  positionMenu(menu, event);
}
