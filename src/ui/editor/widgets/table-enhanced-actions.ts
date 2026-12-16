/** 普通表按需转换、合并、拆分和底色。只在确认后用一次文本事务替换目标表格。 */
import { escapeUnknownTags } from '../text-styles';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { t } from '../../../core/i18n';
import { newCell, parseGrid, serializeGrid, type Grid } from './table-enhanced';
import { tableRows } from './table-source';

export function addEnhancedActions(
  view: EditorView,
  table: SyntaxNode,
  wrapper: HTMLElement,
  r: number,
  c: number,
  append: (text: string, run: () => void, primary?: boolean) => void,
) {
  const state = view.state;
  const rich = table.name === 'HTMLBlock';
  const selected = Array.from(wrapper.querySelectorAll<HTMLTableCellElement>('.md-cell-selected'));
  const origin = wrapper.querySelector('table')?.rows[r]?.cells[c];
  if (!origin) return;
  const targets = selected.includes(origin) ? selected : [origin];
  const positions = targets.map(el => [(el.parentElement as HTMLTableRowElement).rowIndex, el.cellIndex]);
  const [top, left] = positions[0],
    [bottom, right] = positions[positions.length - 1];
  const source = state.sliceDoc(table.from, table.to);
  const model = () => {
    if (rich) return parseGrid(source);
    if (source.includes('\ufffc') || (/<[a-z/]/i.test(source) && escapeUnknownTags(source) !== source)) return null;
    const rows = tableRows(state, table);
    const columns = wrapper.querySelector('table')?.rows[0].cells;
    if (!columns || rows.some(row => row.cells.length !== columns.length)) return null;
    return rows.map(row =>
      row.cells.map((item, i) => newCell(state.sliceDoc(item.from, item.to).trim(), columns[i].style.textAlign)),
    );
  };
  const apply = (change: (grid: Grid) => boolean) => {
    if (view.state.doc !== state.doc || view.state.readOnly || !wrapper.isConnected) return;
    const grid = model();
    if (!grid) return window.alert(t('这张表无法无损转换，请先在源码模式检查行列和附件。'));
    if (!change(grid)) return window.alert(t('请在同一区域内选择完整的单元格。'));
    let insert = serializeGrid(grid);
    if (!parseGrid(insert)) return window.alert(t('这张表无法无损转换，请先在源码模式检查行列和附件。'));
    if (insert === source) return;
    // HTML 块直到空行才结束，避免覆盖紧跟其后的标题、列表或代码块。
    if (!rich && table.to < state.doc.length && state.doc.lineAt(table.to + 1).length) insert += '\n';
    if (!rich && !window.confirm(t('仅将当前表转换为增强表格？源码模式将显示 HTML 标签，可一次撤销本次操作和转换。')))
      return;
    if (view.state.doc !== state.doc || view.state.readOnly || !wrapper.isConnected) return;
    view.dispatch({
      changes: { from: table.from, to: table.to, insert },
      userEvent: 'input.table',
      annotations: isolateHistory.of('full'),
    });
    view.focus();
  };
  if (top > 0 && positions.length > 1 && targets.every(el => !el.hidden && el.colSpan === 1 && el.rowSpan === 1)) {
    append(
      t('合并单元格'),
      () =>
        apply(grid => {
          if ((bottom - top + 1) * (right - left + 1) !== positions.length) return false;
          const first = grid[top][left];
          if (!first) return false;
          const texts: string[] = [];
          for (const [a, b] of positions) {
            const cell = grid[a][b];
            if (!cell || cell.across !== 1 || cell.down !== 1) return false;
            if (cell.text && cell.text !== '&nbsp;') texts.push(cell.text);
            grid[a][b] = null;
          }
          first.text = texts.join('<br>');
          first.down = bottom - top + 1;
          first.across = right - left + 1;
          grid[top][left] = first;
          return true;
        }),
      true,
    );
  }
  if (origin.rowSpan > 1 || origin.colSpan > 1)
    append(
      t('拆分单元格'),
      () =>
        apply(grid => {
          const cell = grid[r][c];
          if (!cell) return false;
          for (let a = r; a < r + cell.down; a++)
            for (let b = c; b < c + cell.across; b++) {
              if (a !== r || b !== c) grid[a][b] = newCell('', grid[0][b]?.align);
            }
          cell.down = 1;
          cell.across = 1;
          return true;
        }),
      true,
    );
  if (rich) {
    const expandRow = (at: number) =>
      apply(grid => {
        if (grid.slice(0, at).some((row, i) => row.some(cell => cell && i + cell.down > at))) return false;
        grid.splice(
          at,
          0,
          grid[0].map(col => newCell('', col?.align)),
        );
        return true;
      });
    const expandColumn = (at: number) =>
      apply(grid => {
        if (grid.some(row => row.some((cell, i) => i < at && cell && i + cell.across > at))) return false;
        for (const row of grid) row.splice(at, 0, newCell());
        return true;
      });
    if (r) append(t('上方插入行'), () => expandRow(r), true);
    append(t('下方插入行'), () => expandRow(r + origin.rowSpan), true);
    append(t('左侧插入列'), () => expandColumn(c), true);
    append(t('右侧插入列'), () => expandColumn(c + origin.colSpan), true);
    if (r)
      append(
        t('删除该行'),
        () =>
          apply(grid => {
            if (grid[r].some(cell => !cell || cell.down !== 1)) return false;
            grid.splice(r, 1);
            return true;
          }),
        true,
      );
    if (origin.parentElement!.children.length > 1)
      append(
        t('删除该列'),
        () =>
          apply(grid => {
            if (grid.some(row => row[c]?.across !== 1)) return false;
            for (const row of grid) row.splice(c, 1);
            return true;
          }),
        true,
      );
    for (const [label, align] of [
      [t('该列左对齐'), 'left'],
      [t('该列居中对齐'), 'center'],
      [t('该列右对齐'), 'right'],
    ]) {
      append(label, () =>
        apply(grid => {
          for (const row of grid) {
            const cell = row[c];
            if (cell) cell.align = align;
          }
          return true;
        }),
      );
    }
  }
  const fill = (color: string) =>
    apply(grid => {
      for (const [a, b] of positions) {
        const cell = grid[a][b];
        if (!cell) return false;
        cell.fill = color;
      }
      return true;
    });
  append(t('浅黄底色'), () => fill('#fff1a8'));
  append(t('浅蓝底色'), () => fill('#cde8ff'));
  if (rich && targets.some(el => el.style.backgroundColor)) append(t('清除底色'), () => fill(''));
}
