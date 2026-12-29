/** 表格挂件组装：渲染定位辅助 + 单元格打开入口 + 键盘导航。 */
import { appendClipboardMenu, appendTextStyleMenu } from '../text-style-menu';
import { positionMenu } from '../../primitives';
import type { EditorView } from '@codemirror/view';
import { activeEditors, commitActiveCell, liveTableFrom, openCells, renderTable, type CellPoint } from './table-dom';
import { layouts } from './table-layout';
import { pasteTableSelection, quoteField } from './table-clipboard';
import { focusTableParagraph, tableAt, tableRows } from './table-source';
import { tableControls, tableFlushers } from './table-controls';
import { openTableCell } from './table-cell-edit';
import { showTableMenu } from './table-menu';

export { activeEditors, commitActiveCell, liveTableFrom, openCells, renderTable, type CellPoint } from './table-dom';
export type { CellExit } from './table-cell-edit';
export { openTableCell } from './table-cell-edit';
export { showTableMenu } from './table-menu';
export { tableControls } from './table-controls';

/** 销毁渲染表格：提交/关闭当前编辑中的单元格。 */
export function destroyRenderedTable(wrapper: HTMLElement): void {
  layouts.get(wrapper)?.destroy();
  activeEditors.get(wrapper)?.();
}

/** 装配渲染表格：控制条 + 单元格点击打开 + 拖选 + 右键菜单。 */
export function editRenderedTable(
  wrapper: HTMLElement,
  view: EditorView,
  sourceFrom: number,
  flushRows?: () => void,
): void {
  wrapper.dataset.tableSource = String(sourceFrom);
  wrapper.contentEditable = 'false';
  wrapper.tabIndex = -1;
  if (flushRows) tableFlushers.set(wrapper, flushRows);
  if (!wrapper.dataset.enhanced) tableControls(wrapper, view, sourceFrom);
  const currentFrom = () => liveTableFrom(view, wrapper, sourceFrom);
  const open = (row: number, column: number, point?: CellPoint) => {
    tableFlushers.get(wrapper)?.();
    openTableCell(view, currentFrom(), row, column, point);
  };
  openCells.set(wrapper, open);
  const clearCells = () =>
    wrapper.querySelectorAll('.md-cell-selected').forEach(cell => cell.classList.remove('md-cell-selected'));
  wrapper.addEventListener('focusout', event => {
    if (!wrapper.contains(event.relatedTarget as Node | null)) clearCells();
  });
  wrapper.addEventListener('keydown', event => {
    if (event.key === 'Escape' && wrapper.querySelector('.md-cell-selected')) {
      clearCells();
      view.focus();
      event.preventDefault();
      event.stopPropagation();
    } else if (
      event.key === 'Enter' &&
      event.target instanceof HTMLTableCellElement &&
      !event.target.isContentEditable
    ) {
      const cell = event.target;
      event.preventDefault();
      event.stopPropagation();
      open((cell.parentElement as HTMLTableRowElement).rowIndex, cell.cellIndex);
    }
  });
  wrapper.addEventListener('paste', event => pasteTableSelection(view, wrapper, currentFrom, event));
  wrapper.addEventListener('copy', event => {
    if (!wrapper.querySelector('.md-cell-selected') || !event.clipboardData) return;
    const lines = Array.from(wrapper.querySelector('table')!.rows, tr =>
      Array.from(tr.querySelectorAll<HTMLElement>('.md-cell-selected'), td =>
        quoteField(td.innerText.replace(/\u00a0/g, ' ')),
      ).join('\t'),
    );
    const selected = Array.from(wrapper.querySelector('table')!.rows).flatMap((tr, i) =>
      tr.querySelector('.md-cell-selected') ? [lines[i]] : [],
    );
    event.clipboardData.setData('text/plain', selected.join('\n'));
    event.preventDefault();
    event.stopPropagation();
  });
  function hit(event: MouseEvent) {
    const cell = (event.target as Element).closest<HTMLTableCellElement>('th,td');
    return cell && !cell.closest('.md-table-sentinel') && cell.closest('table') === wrapper.querySelector('table')
      ? cell
      : null;
  }
  wrapper.addEventListener('mousedown', event => {
    const cell = hit(event);
    if ((event.target as Element).closest('button')) return;
    if (!cell) {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      const from = commitActiveCell(view, currentFrom());
      const current = renderTable(view, from);
      const table = tableAt(view.state, from);
      const grid = current?.querySelector('table')?.getBoundingClientRect();
      if (table && grid && (event.clientY >= grid.bottom || event.clientY < grid.top)) {
        focusTableParagraph(view, table, event.clientY < grid.top ? -1 : 1);
        return;
      }
      current?.focus({ preventScroll: true });
      current?.querySelectorAll('.md-cell-selected').forEach(td => td.classList.remove('md-cell-selected'));
      window.getSelection()?.removeAllRanges();
      return;
    }
    if (view.state.readOnly) return;
    tableFlushers.get(wrapper)?.();
    if (event.button !== 2 || !cell.classList.contains('md-cell-selected')) clearCells();
    if (event.button === 2) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey) return;
    event.stopPropagation();
    const originRow = (cell.parentElement as HTMLTableRowElement).rowIndex,
      originCol = cell.cellIndex;
    const drag = new AbortController();
    let selecting = false;
    const stop = () => drag.abort();
    window.addEventListener('blur', stop, { once: true, signal: drag.signal });
    const selectTo = (move: MouseEvent) => {
      if (!selecting && Math.hypot(move.clientX - event.clientX, move.clientY - event.clientY) < 3) return;
      const target = document.elementFromPoint(move.clientX, move.clientY)?.closest<HTMLTableCellElement>('th,td');
      const current = target?.closest<HTMLElement>('[data-table-source]');
      if (
        !target ||
        target.closest('.md-table-sentinel') ||
        !current ||
        current.dataset.tableSource !== wrapper.dataset.tableSource ||
        !view.contentDOM.contains(current)
      )
        return;
      const row = (target.parentElement as HTMLTableRowElement).rowIndex,
        col = target.cellIndex;
      if (!selecting && row === originRow && col === originCol) return;
      selecting = true;
      move.preventDefault();
      move.stopImmediatePropagation();
      const from = commitActiveCell(view, Number(current.dataset.tableSource));
      const live = renderTable(view, from);
      if (!live) return;
      live.tabIndex = -1;
      live.focus({ preventScroll: true });
      window.getSelection()?.removeAllRanges();
      for (const tr of live.querySelector('table')!.rows)
        for (const td of tr.cells) {
          td.classList.toggle(
            'md-cell-selected',
            (tr.rowIndex - originRow) * (tr.rowIndex - row) <= 0 &&
              (td.cellIndex - originCol) * (td.cellIndex - col) <= 0,
          );
        }
    };
    // Chromium 可能合并拖动中的移动事件，松开时再核对最终落点。
    document.addEventListener(
      'mouseup',
      up => {
        stop();
        if (up.button === 0) selectTo(up);
      },
      { once: true, capture: true, signal: drag.signal },
    );
    document.addEventListener(
      'mousemove',
      move => {
        if (!(move.buttons & 1)) stop();
        else selectTo(move);
      },
      { capture: true, signal: drag.signal },
    );
    if (cell.isContentEditable) return;
    const row = (cell.parentElement as HTMLTableRowElement).rowIndex,
      column = cell.cellIndex;
    const point = { x: event.clientX, y: event.clientY };
    if (!view.contentDOM.querySelector('.md-cell-input:focus')) {
      event.preventDefault();
      open(row, column, point);
      return;
    }
    event.preventDefault();
    const from = commitActiveCell(view, currentFrom());
    const current = renderTable(view, from);
    if (current) openCells.get(current)?.(row, column, point);
  });
  wrapper.addEventListener('contextmenu', event => {
    const cell = hit(event);
    if (view.state.readOnly || !cell) return;
    tableFlushers.get(wrapper)?.();
    const rowIndex = (cell.parentElement as HTMLTableRowElement).rowIndex,
      column = cell.cellIndex;
    const range = window.getSelection()?.rangeCount ? window.getSelection()!.getRangeAt(0) : null;
    if (range && !range.collapsed && cell.isContentEditable && cell.contains(range.commonAncestorContainer)) {
      event.preventDefault();
      event.stopPropagation();
      const menu = document.getElementById('context-menu')!;
      menu.replaceChildren();
      menu.classList.remove('has-tones');
      appendClipboardMenu(menu, {
        canCut: true,
        canCopy: true,
        canPaste: true,
        onBeforeAction: () => cell.focus(),
      });
      menu.append(document.createElement('hr'));
      appendTextStyleMenu(menu, event, view, cell);
      positionMenu(menu, event);
      return;
    }
    let offsets: [number, number] | undefined;
    if (range && cell.contains(range.startContainer) && cell.contains(range.endContainer)) {
      const prefix = document.createRange();
      prefix.selectNodeContents(cell);
      prefix.setEnd(range.startContainer, range.startOffset);
      const start = prefix.toString().length;
      offsets = [start, start + range.toString().length];
    }
    const table = tableAt(view.state, commitActiveCell(view, currentFrom()));
    if (!table) return;
    event.preventDefault();
    event.stopPropagation();
    showTableMenu(view, table, rowIndex, column, event, offsets);
  });
}

/** 方向键在表格单元格间导航（跨格移动光标/追加行）。 */
export function moveTableCell(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view,
    { main } = state.selection;
  if (state.readOnly || view.composing || !main.empty) return false;
  const table = tableAt(state, main.head);
  if (!table) return false;
  const rows = tableRows(state, table);
  const wrapper = renderTable(view, table.from);
  const open = wrapper && openCells.get(wrapper);
  if (open) {
    if (direction > 0) open(0, 0);
    else {
      const row = rows.length - 1;
      open(row, (rows[0]?.cells.length ?? 1) - 1);
    }
    return true;
  }
  if (table.name === 'HTMLBlock') return false;
  const cells = rows.flatMap(row => row.cells);
  const index = cells.findIndex(cell => main.head >= cell.from && main.head <= cell.to);
  if (index < 0) return false;
  const next = cells[index + direction];
  if (next) {
    view.dispatch({ selection: { anchor: next.caret }, scrollIntoView: true, userEvent: 'select.table' });
    return true;
  }
  if (direction === 1 && rows.length) {
    const last = rows[rows.length - 1].row;
    const prefix = state.sliceDoc(state.doc.lineAt(last.from).from, last.from);
    const leading = '\n' + prefix + '|';
    const insert = leading + '   |'.repeat(rows[0].cells.length);
    view.dispatch({
      changes: { from: table.to, insert },
      selection: { anchor: table.to + leading.length + 1 },
      scrollIntoView: true,
      userEvent: 'input.table',
    });
  }
  return true;
}
