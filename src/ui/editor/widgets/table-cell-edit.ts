/** 单元格编辑会话：contenteditable 切换、提交回写与方向键导航。 */
import { encodeRich, newCell, parseGrid, richRow } from './table-enhanced';
import { beginEditorInput } from '../write-hold';
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { tableAt, tableRows } from './table-source';
import { pasteCellText } from './table-clipboard';
import { readCell } from './table-cell-text';
import { appendRow } from './table-column';
import { adjacentFormula, revealFormula } from './table-formula';
import { renderTable, activeEditors, pendingCells, type CellPoint } from './table-dom';

export type CellExit = 'commit' | 'escape' | 'next' | 'previous' | 'down';

/** 选中单元格文本本体：以字符为准，跳过块级空白与首尾空白。 */
function selectCellText(cell: HTMLElement): void {
  const selection = window.getSelection();
  if (!selection) return;
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  let first: Text | null = null;
  let last: Text | null = null;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text;
    if (!text.data.trim()) continue;
    first ??= text;
    last = text;
  }
  const range = document.createRange();
  if (!first || !last) {
    range.selectNodeContents(cell);
    range.collapse(true);
  } else {
    range.setStart(first, first.data.length - first.data.replace(/^\s+/, '').length);
    range.setEnd(last, last.data.replace(/\s+$/, '').length);
  }
  selection.removeAllRanges();
  selection.addRange(range);
}

const protectedInline = '[data-math-source],[data-cell-formula-source],code';

export function intersectsProtectedInline(cell: HTMLElement, range: Range) {
  return Array.from(cell.querySelectorAll(protectedInline)).some(el => range.intersectsNode(el));
}

/** 混合选区逐段清除。仅选普通文本，不把链接标记、公式排版或行内代码交给 removeFormat。 */
function clearMixedFormat(cell: HTMLElement, selection: Selection, range: Range) {
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  const parts: Range[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (
      !parent ||
      !range.intersectsNode(node) ||
      parent.closest(protectedInline + ',.external-link-mark,.md-table-column-grip')
    )
      continue;
    const style = parent.closest('strong,b,em,i,s,del,strike,u,sup,sub,mark,font,span[style]');
    if (!style || !cell.contains(style)) continue;
    const part = document.createRange();
    part.selectNodeContents(node);
    if (range.startContainer === node) part.setStart(node, range.startOffset);
    if (range.endContainer === node) part.setEnd(node, range.endOffset);
    if (!part.collapsed) parts.push(part);
  }
  // 从尾部处理，避免前段拆分文本影响后段的选区边界。
  for (const part of parts.reverse()) {
    if (part.collapsed || !cell.contains(part.commonAncestorContainer)) continue;
    selection.removeAllRanges();
    selection.addRange(part);
    document.execCommand('removeFormat');
  }
}

/** 格内格式与输入共用浏览器撤销历史。跨格和部分公式选区不得改写。 */
export function toggleCellInline(
  cell: HTMLElement,
  kind:
    | 'bold'
    | 'italic'
    | 'strikeThrough'
    | 'underline'
    | 'superscript'
    | 'subscript'
    | 'foreColor'
    | 'hiliteColor'
    | 'removeFormat',
  value?: string,
): void {
  const selection = window.getSelection();
  if (!cell.isContentEditable || !selection || !selection.rangeCount) return;
  const range = selection.getRangeAt(0);
  if (!cell.contains(range.commonAncestorContainer)) return;
  if (range.collapsed) return;
  const mixed = intersectsProtectedInline(cell, range);
  if (
    kind === 'removeFormat' &&
    (mixed || Array.from(cell.querySelectorAll('a')).some(el => range.intersectsNode(el)))
  ) {
    clearMixedFormat(cell, selection, range);
    return;
  }
  if (mixed) return;
  document.execCommand(kind, false, value);
}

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
  const grid = table.name === 'HTMLBlock' ? parseGrid(state.sliceDoc(table.from, table.to)) : null;
  if (grid && !grid[rowIndex]?.[column]) return;
  const entry = rows[rowIndex];
  const width = rows[0]?.cells.length ?? 0;
  if (!entry || column >= width) return;
  const target = entry.cells[column];
  const raw = target ? state.sliceDoc(target.from, target.to) : '';
  const original = raw.trim();
  // Chromium 的 removeFormat 不会清理语义 mark 和 del。切到等价的可编辑表示，写回仍用原始标记。
  for (const tag of cell.querySelectorAll('mark,del')) {
    const inline = document.createElement(tag.matches('mark') ? 'span' : 's');
    if (tag.matches('mark')) {
      inline.style.backgroundColor = '#fff1a8';
      inline.style.color = '#222';
    }
    inline.append(...Array.from(tag.childNodes));
    tag.replaceWith(inline);
  }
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

  let endComposition: (() => void) | undefined;
  const releaseComposition = () => {
    endComposition?.();
    endComposition = undefined;
    delete cell.dataset.composing;
  };
  cell.addEventListener(
    'compositionstart',
    () => {
      endComposition ??= beginEditorInput(view);
      cell.dataset.composing = '';
    },
    { signal },
  );
  cell.addEventListener('compositionend', releaseComposition, { signal });
  const close = () => {
    releaseComposition();
    events.abort();
    activeEditors.delete(wrapper);
    pendingCells.delete(view);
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
      if (grid && target) {
        changes.push({ from: target.from, to: target.to, insert: encodeRich(value) });
      } else if (target) {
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
    const step = action === 'down' ? width : action === 'next' ? 1 : action === 'previous' ? -1 : 0;
    let next = index + step;
    while (grid && step && next >= 0 && next < rows.length * width && !grid[Math.floor(next / width)][next % width])
      next += step;
    if (step > 0 && next >= rows.length * width && (!grid || grid.length < 399)) {
      if (grid) {
        const at = table.to - '</tbody></table>'.length;
        changes.push({ from: at, insert: richRow(grid[0].map(c => newCell('', c?.align))) });
      } else changes.push(appendRow(state, table));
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
  const commit = () => finish('commit');
  pendingCells.set(view, {
    changed: () => !!endComposition || readCell(cell) !== initial,
    composing: () => !!endComposition,
    commit,
  });
  // CodeMirror 回收离屏部件时可能不发 blur，等视图更新结束后再提交。
  activeEditors.set(wrapper, () => queueMicrotask(commit));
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
      pasteCellText(event.clipboardData);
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
      if (event.isComposing || endComposition || event.keyCode === 229) {
        // 部分输入法在 compositionend 同一轮发出 229。禁止换格和浏览器默认换行，保留选字。
        if (event.key === 'Enter' || event.key === 'Tab' || event.key.startsWith('Arrow')) event.preventDefault();
        event.stopPropagation();
        return;
      }
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
        selectCellText(cell);
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (event.altKey || event.metaKey || event.ctrlKey) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (event.shiftKey) document.execCommand('insertLineBreak');
        else finish('down');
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
          const stride = (backward ? -1 : 1) * (vertical ? width : 1);
          let index = rowIndex * width + column + stride;
          while (grid && index >= 0 && index < rows.length * width && !grid[Math.floor(index / width)][index % width])
            index += stride;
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
    } else if (placement === 'select') {
      selectCellText(cell);
      return;
    } else {
      range.selectNodeContents(cell);
      range.collapse(placement === 'start');
    }
  }
  window.getSelection()?.removeAllRanges();
  window.getSelection()?.addRange(range);
}
