/** 表格挂件组装：渲染定位辅助 + 单元格打开入口 + 键盘导航。 */
import type { EditorView } from '@codemirror/view';
import { tableAt, tableRows } from './table-source';
import { tableControls, tableFlushers } from './table-controls';
import { openTableCell } from './table-cell-edit';
import { showTableMenu } from './table-menu';

export type { CellExit } from './table-cell-edit';
export { openTableCell } from './table-cell-edit';
export { showTableMenu } from './table-menu';
export { tableControls } from './table-controls';

export type CellPoint = { x: number; y: number };

export const openCells = new WeakMap<HTMLElement, (row: number, column: number, point?: CellPoint) => void>();
export const activeEditors = new WeakMap<HTMLElement, () => void>();

/** 从渲染 DOM 反推真实表格源码位置（DOM 连接时优先实时定位）。 */
export function liveTableFrom(view: EditorView, wrapper: HTMLElement, fallback: number): number {
  if (wrapper.isConnected) {
    try {
      const pos = view.posAtDOM(wrapper);
      if (pos >= 0) {
        wrapper.dataset.tableSource = String(pos);
        return pos;
      }
    } catch {}
  }
  const attr = Number(wrapper.dataset.tableSource);
  return Number.isFinite(attr) ? attr : fallback;
}

/** 查找渲染表格元素：优先 data-table-source 精确匹配，否则全量扫描。 */
export function renderTable(view: EditorView, from: number): HTMLElement | null {
  const direct = view.contentDOM.querySelector<HTMLElement>('[data-table-source="' + from + '"]');
  if (direct && liveTableFrom(view, direct, from) === from) return direct;
  for (const el of view.contentDOM.querySelectorAll<HTMLElement>('[data-table-source]')) {
    if (liveTableFrom(view, el, from) === from) return el;
  }
  return direct;
}

/** 提交当前激活单元格（失焦），返回映射后的表格起点。 */
export function commitActiveCell(view: EditorView, from: number): number {
  const active = view.contentDOM.querySelector<HTMLElement>('.md-cell-input:focus');
  if (!active) return from;
  const activeFrom = Number(active.closest<HTMLElement>('[data-table-source]')?.dataset.tableSource);
  const length = view.state.doc.length;
  active.blur();
  return activeFrom < from ? from + view.state.doc.length - length : from;
}

/** 销毁渲染表格：提交/关闭当前编辑中的单元格。 */
export function destroyRenderedTable(wrapper: HTMLElement): void {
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
  wrapper.tabIndex = -1;
  if (flushRows) tableFlushers.set(wrapper, flushRows);
  tableControls(wrapper, view, sourceFrom);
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
  wrapper.addEventListener('copy', event => {
    if (!wrapper.querySelector('.md-cell-selected') || !event.clipboardData) return;
    const lines = Array.from(wrapper.querySelector('table')!.rows, tr =>
      Array.from(tr.querySelectorAll<HTMLElement>('.md-cell-selected'), td => td.innerText).join('\t'),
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
    return cell?.closest('table') === wrapper.querySelector('table') ? cell : null;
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
      current?.focus({ preventScroll: true });
      current?.querySelectorAll('.md-cell-selected').forEach(td => td.classList.remove('md-cell-selected'));
      window.getSelection()?.removeAllRanges();
      return;
    }
    if (view.state.readOnly) return;
    clearCells();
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
    document.addEventListener('mouseup', stop, { once: true, capture: true, signal: drag.signal });
    document.addEventListener(
      'mousemove',
      move => {
        if (!move.buttons) {
          stop();
          return;
        }
        const target = document.elementFromPoint(move.clientX, move.clientY)?.closest<HTMLTableCellElement>('th,td');
        const current = target?.closest<HTMLElement>('[data-table-source]');
        if (
          !target ||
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
