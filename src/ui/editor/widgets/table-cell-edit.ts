/** 单元格编辑会话：contenteditable 切换、提交回写与方向键导航。 */
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { tableAt, tableRows } from './table-source';
import { readCell } from './table-cell-text';
import { appendRow } from './table-column';
import { adjacentFormula, revealFormula } from './table-formula';
import { renderTable, activeEditors, type CellPoint } from './table';

export type CellExit = 'commit' | 'escape' | 'next' | 'previous';

/** 打开单元格为可编辑态：失焦提交、Enter/Tab 导航、箭头跨格。 */
export function openTableCell(
  view: EditorView,
  sourceFrom: number,
  rowIndex: number,
  column: number,
  point?: CellPoint,
  placement: 'start' | 'end' | 'select' = 'end',
): void {
  const { state } = view;
  const table = tableAt(state, sourceFrom);
  const wrapper = renderTable(view, sourceFrom);
  const cell = wrapper?.querySelector<HTMLTableElement>('table')?.rows[rowIndex]?.cells[column];
  if (!table || !wrapper || !cell || state.readOnly || cell.isContentEditable) return;
  const rows = tableRows(state, table);
  const entry = rows[rowIndex];
  const width = rows[0]?.cells.length ?? 0;
  if (!entry || column >= width) return;
  const target = entry.cells[column];
  const raw = target ? state.sliceDoc(target.from, target.to) : '';
  const original = raw.trim();
  const initial = readCell(cell);
  const grip = cell.querySelector('.md-table-column-grip');
  const originalNodes = Array.from(cell.childNodes, node => (node === grip ? node : node.cloneNode(true)));
  const events = new AbortController();
  const { signal } = events;
  const math = cell.querySelectorAll<HTMLElement>('[data-math-source]');
  for (const formula of math) formula.contentEditable = 'false';
  cell.contentEditable = 'true';
  cell.spellcheck = false;
  cell.classList.add('md-cell-input');

  const close = () => {
    events.abort();
    activeEditors.delete(wrapper);
    for (const formula of math) formula.removeAttribute('contenteditable');
    cell.removeAttribute('contenteditable');
    cell.removeAttribute('spellcheck');
    cell.classList.remove('md-cell-input');
  };
  const finish = (action: CellExit) => {
    if (signal.aborted) return;
    const value = readCell(cell);
    const changed = value !== initial;
    const openedFormula = !!cell.querySelector('[data-cell-formula-source]');
    close();
    if (view.state.doc !== state.doc || view.state.readOnly) {
      if (changed || openedFormula) cell.replaceChildren(...originalNodes);
      return;
    }
    if (openedFormula && !changed) cell.replaceChildren(...originalNodes);
    const changes: Array<{ from: number; to?: number; insert: string }> = [];
    if (changed) {
      if (target) {
        const insert = value || (rowIndex === 0 ? '&nbsp;' : '');
        const padding = original ? raw.slice(0, raw.indexOf(original)) : ' ';
        const tail = original ? raw.slice(raw.indexOf(original) + original.length) : ' ';
        changes.push({ from: target.from, to: target.to, insert: padding + insert + tail });
      } else {
        const trailing = state.sliceDoc(entry.row.to - 1, entry.row.to) === '|';
        changes.push({
          from: entry.row.to,
          insert: (trailing ? '' : ' |') + '   |'.repeat(column - entry.cells.length) + ' ' + value + ' |',
        });
      }
    }
    const index = rowIndex * width + column;
    const step = action === 'next' ? 1 : action === 'previous' ? -1 : 0;
    const next = index + step;
    if (step > 0 && next >= rows.length * width) {
      changes.push(appendRow(state, table));
    }
    if (changes.length) view.dispatch({ changes, userEvent: 'input.table', annotations: isolateHistory.of('full') });
    if (step && next >= 0) openTableCell(view, sourceFrom, Math.floor(next / width), next % width, undefined, 'select');
    else if (action === 'escape') {
      const current = renderTable(view, sourceFrom)?.querySelector('table')?.rows[rowIndex]?.cells[column];
      if (current) {
        current.tabIndex = -1;
        current.focus({ preventScroll: true });
        window.getSelection()?.collapse(current, 0);
      }
    } else if (step) view.focus();
  };
  activeEditors.set(wrapper, close);
  cell.addEventListener('blur', () => finish('commit'), { signal });

  cell.addEventListener(
    'mousedown',
    event => {
      if (event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey) return;
      const near = adjacentFormula(cell, event.clientX, event.clientY);
      if (!near) return;
      event.preventDefault();
      event.stopPropagation();
      revealFormula(near.formula, near.inside ? 'inside' : near.side);
    },
    { signal },
  );
  cell.addEventListener(
    'paste',
    event => {
      event.stopPropagation();
      event.preventDefault();
      document.execCommand(
        'insertText',
        false,
        (event.clipboardData?.getData('text/plain') ?? '').replace(/\r\n?|\n/g, ' '),
      );
    },
    { signal },
  );
  cell.addEventListener(
    'drop',
    event => {
      event.preventDefault();
      event.stopPropagation();
    },
    { signal },
  );
  cell.addEventListener(
    'keydown',
    event => {
      if (event.isComposing) return;
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        const range = document.createRange();
        range.selectNodeContents(cell);
        window.getSelection()?.removeAllRanges();
        window.getSelection()?.addRange(range);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        document.execCommand('insertLineBreak');
        return;
      }
      const selection = window.getSelection();
      if (!event.shiftKey && selection?.isCollapsed && selection.rangeCount && event.key.startsWith('Arrow')) {
        const range = selection.getRangeAt(0);
        const before = document.createRange();
        before.selectNodeContents(cell);
        const after = before.cloneRange();
        before.setEnd(range.startContainer, range.startOffset);
        after.setStart(range.endContainer, range.endOffset);
        const backward = event.key === 'ArrowLeft' || event.key === 'ArrowUp';
        const vertical = event.key === 'ArrowUp' || event.key === 'ArrowDown';
        const caret = range.getBoundingClientRect();
        const side = backward ? before : after;
        const inside = vertical
          ? Array.from(side.getClientRects()).some(
              rect => rect.height > 0 && (backward ? rect.bottom <= caret.top + 1 : rect.top >= caret.bottom - 1),
            )
          : side.toString().length > 0 || !!side.cloneContents().querySelector('br,[data-math-source]');
        if (!inside) {
          const index = rowIndex * width + column + (backward ? -1 : 1) * (vertical ? width : 1);
          event.preventDefault();
          event.stopPropagation();
          finish('commit');
          if (index < 0 || index >= rows.length * width) {
            const current = tableAt(view.state, sourceFrom);
            if (current) {
              const pos = index < 0 ? Math.max(0, current.from - 1) : Math.min(view.state.doc.length, current.to + 1);
              view.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
              view.focus();
            }
          } else {
            const row = Math.floor(index / width),
              col = index % width;
            const target = renderTable(view, sourceFrom)?.querySelector('table')?.rows[row]?.cells[col];
            const box = target?.getBoundingClientRect();
            const hit =
              vertical && box && caret.height
                ? {
                    x: Math.min(box.right - 2, Math.max(box.left + 2, caret.x)),
                    y: backward ? box.bottom - 5 : box.top + 5,
                  }
                : undefined;
            openTableCell(view, sourceFrom, row, col, hit, backward ? 'end' : 'start');
          }
          return;
        }
      }
      const action =
        event.key === 'Escape' ? 'escape' : event.key === 'Tab' ? (event.shiftKey ? 'previous' : 'next') : null;
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      finish(action);
    },
    { signal },
  );
  cell.focus({ preventScroll: true });
  if (point) {
    const near = adjacentFormula(cell, point.x, point.y);
    if (near) {
      revealFormula(near.formula, near.inside ? 'inside' : near.side);
      return;
    }
  }
  let range = point ? document.caretRangeFromPoint(point.x, point.y) : null;
  const start = range?.startContainer;
  const startElement = start?.nodeType === Node.ELEMENT_NODE ? (start as Element) : start?.parentElement;
  if (!range || !start || !cell.contains(start) || startElement?.closest('.katex,[data-math-source]')) {
    const formula = point ? cell.querySelector<HTMLElement>('[data-math-source]') : null;
    const box = formula?.getBoundingClientRect();
    range = document.createRange();
    if (formula && box && point && point.y >= box.top && point.y <= box.bottom) {
      if (point.x < box.left + box.width / 2) range.setStartBefore(formula);
      else range.setStartAfter(formula);
      range.collapse(true);
    } else {
      range.selectNodeContents(cell);
      if (placement !== 'select') range.collapse(placement === 'start');
    }
  }
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
}
