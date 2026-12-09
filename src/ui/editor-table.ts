/** 用 Markdown 语法树定位表格单元格，保留源码的分隔符和对齐。 */
import { t } from '../core/i18n';
import { isolateHistory } from '@codemirror/commands';
import { syntaxTree } from '@codemirror/language';
import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { positionMenu } from './context-menu';
function tableAt(state: EditorState, pos: number): SyntaxNode | null {
  const tree = syntaxTree(state);
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name === 'Table') return node;
    }
  }
  return null;
}
function tableRows(state: EditorState, table: SyntaxNode) {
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
type CellExit = 'commit' | 'escape' | 'next' | 'previous';
type CellPoint = { x: number; y: number };
const openCells = new WeakMap<HTMLElement, (row: number, column: number, point?: CellPoint) => void>();
const activeEditors = new WeakMap<HTMLElement, () => void>();
const tableFlushers = new WeakMap<HTMLElement, () => void>();
function liveTableFrom(view: EditorView, wrapper: HTMLElement, fallback: number): number {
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
function renderedTable(view: EditorView, from: number): HTMLElement | null {
  const direct = view.contentDOM.querySelector<HTMLElement>('[data-table-source="' + from + '"]');
  if (direct && liveTableFrom(view, direct, from) === from) return direct;
  for (const el of view.contentDOM.querySelectorAll<HTMLElement>('[data-table-source]')) {
    if (liveTableFrom(view, el, from) === from) return el;
  }
  return direct;
}

function commitActiveCell(view: EditorView, from: number): number {
  const active = view.contentDOM.querySelector<HTMLElement>('.md-cell-input:focus');
  if (!active) return from;
  const activeFrom = Number(active.closest<HTMLElement>('[data-table-source]')?.dataset.tableSource);
  const length = view.state.doc.length;
  active.blur();
  return activeFrom < from ? from + view.state.doc.length - length : from;
}

export function destroyRenderedTable(wrapper: HTMLElement): void {
  activeEditors.get(wrapper)?.();
}

type FormulaSide = 'left' | 'right';

function adjacentFormula(
  cell: HTMLElement,
  x: number,
  y: number,
): { formula: HTMLElement; side: FormulaSide; inside: boolean } | null {
  const caret = document.caretRangeFromPoint(x, y)?.startContainer;
  const onText = caret?.nodeType === Node.TEXT_NODE && (caret.textContent ?? '').trim().length > 0;
  for (const formula of cell.querySelectorAll<HTMLElement>('[data-math-source]')) {
    const box = formula.getBoundingClientRect();
    if (y < box.top - 2 || y > box.bottom + 2) continue;
    if (x >= box.left && x <= box.right)
      return { formula, side: x < box.left + box.width / 2 ? 'left' : 'right', inside: true };
    const side: FormulaSide = x < box.left ? 'left' : 'right';
    if (!onText && x >= box.left - 12 && x <= box.right + 12) return { formula, side, inside: false };

    const range = document.createRange();
    range.selectNodeContents(cell);
    if (side === 'left') range.setEndBefore(formula);
    else range.setStartAfter(formula);
    if (!range.toString().trim()) return { formula, side, inside: false };
  }
  return null;
}

function revealFormula(formula: HTMLElement, side: FormulaSide | 'inside'): void {
  const source = formula.dataset.mathSource;
  if (source === undefined) return;
  const draft = document.createElement('span');
  draft.dataset.cellFormulaSource = '';
  const text = document.createTextNode('$' + source + '$');
  draft.append(text);
  formula.replaceWith(draft);
  const selection = window.getSelection();
  if (!selection) return;
  selection.removeAllRanges();
  if (side === 'inside') {
    selection.setBaseAndExtent(text, 1, text, text.length - 1);
    return;
  }
  const range = document.createRange();
  if (side === 'left') range.setStartBefore(draft);
  else range.setStartAfter(draft);
  range.collapse(true);
  selection.addRange(range);
}

function cellSource(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE)
    return (node.textContent ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/\r\n?|\n/g, '<br>')
      .replace(/([\\*_\[\]~])/g, '\\$1');
  if (!(node instanceof Element)) return '';
  if (node.matches('.md-table-column-grip')) return '';
  if (node.hasAttribute('data-cell-formula-source')) return node.textContent ?? '';
  const formula = node.getAttribute('data-math-source');
  if (formula !== null) return '$' + formula + '$';
  if (node.matches('br')) return '<br>';
  if (node.matches('code')) {
    const text = node.textContent ?? '';
    const fence = String.fromCharCode(96).repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length)));
    const pad = text.startsWith(String.fromCharCode(96)) || text.endsWith(String.fromCharCode(96)) ? ' ' : '';
    return text ? fence + pad + text + pad + fence : '';
  }
  const text = Array.from(node.childNodes, cellSource).join('');
  if (node.matches('strong,b')) return text ? '**' + text + '**' : '';
  if (node.matches('em,i')) return text ? '*' + text + '*' : '';
  if (node.matches('s,del,strike')) return text ? '~~' + text + '~~' : '';
  if (node.matches('a')) {
    const href = node.getAttribute('data-file-link') ?? node.getAttribute('href');
    if (href)
      return (
        '[' +
        text +
        '](<' +
        href.replace(/>/g, '%3E') +
        '>' +
        (node.getAttribute('title') ? ' ' + JSON.stringify(node.getAttribute('title')) : '') +
        ')'
      );
  }
  if (node.matches('div,p')) return '<br>' + text;
  if (node.matches('span') && !node.attributes.length) return text;
  return node.outerHTML;
}

function readCell(cell: HTMLTableCellElement): string {
  return Array.from(cell.childNodes, cellSource)
    .join('')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\\*\|/g, part => (part.length % 2 === 1 ? '\\' + part : part));
}

function columnChanges(state: EditorState, table: SyntaxNode, change: (cells: string[], empty: string) => void) {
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

function appendRow(state: EditorState, table: SyntaxNode) {
  const rows = tableRows(state, table);
  const last = rows.at(-1)!.row;
  const prefix = state.sliceDoc(state.doc.lineAt(last.from).from, last.from);
  return { from: table.to, insert: '\n' + prefix + '|' + '   |'.repeat(rows[0].cells.length) };
}

function tableControls(wrapper: HTMLElement, view: EditorView, sourceFrom: number) {
  const table = wrapper.querySelector('table');
  if (!table) return;
  const frame = document.createElement('div');
  frame.className = 'md-table-frame';
  table.before(frame);
  frame.append(table);
  const command = (label: string, className: string) => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.title = t(label);
    button.setAttribute('aria-label', button.title);
    button.onmousedown = event => {
      event.preventDefault();
      event.stopPropagation();
    };
    return button;
  };
  const update = (
    change: (state: EditorState, node: SyntaxNode) => { from: number; to?: number; insert: string }[],
  ) => {
    tableFlushers.get(wrapper)?.();
    const from = commitActiveCell(view, liveTableFrom(view, wrapper, sourceFrom));
    const node = tableAt(view.state, from);
    if (!node || view.state.readOnly) return;
    view.dispatch({
      changes: change(view.state, node),
      userEvent: 'input.table',
      annotations: isolateHistory.of('full'),
    });
    return from;
  };
  const mark = (column?: number) => {
    for (const row of table.rows)
      for (const cell of row.cells) cell.classList.toggle('md-table-drop-target', cell.cellIndex === column);
  };
  const move = (from: number, to: number) => {
    if (to === from || to < 0 || to >= table.rows[0].cells.length) return;
    update((state, node) => columnChanges(state, node, cells => cells.splice(to, 0, cells.splice(from, 1)[0])));
  };
  for (const header of table.tHead?.rows[0]?.cells ?? []) {
    const grip = command('拖动列', 'md-table-column-grip');
    grip.contentEditable = 'false';
    let drag: { pointer: number; x: number; y: number; target?: number } | undefined;
    const reset = () => {
      drag = undefined;
      mark();
    };
    grip.onpointerdown = event => {
      if (event.button !== 0 || view.state.readOnly) return;
      event.preventDefault();
      event.stopPropagation();
      grip.setPointerCapture(event.pointerId);
      drag = { pointer: event.pointerId, x: event.clientX, y: event.clientY };
    };
    grip.onpointermove = event => {
      if (!drag || drag.pointer !== event.pointerId || Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 4)
        return;
      const hit = document.elementFromPoint(event.clientX, event.clientY)?.closest<HTMLTableCellElement>('th,td');
      drag.target = hit?.closest('table') === table ? hit.cellIndex : undefined;
      mark(drag.target);
    };
    grip.onpointerup = event => {
      if (!drag || drag.pointer !== event.pointerId) return;
      const target = drag.target;
      reset();
      if (target !== undefined) move(header.cellIndex, target);
    };
    grip.onlostpointercapture = reset;
    grip.onkeydown = event => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      event.stopPropagation();
      move(header.cellIndex, header.cellIndex + (event.key === 'ArrowLeft' ? -1 : 1));
    };
    header.append(grip);
  }
}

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
      const current = renderedTable(view, from);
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
        const live = renderedTable(view, from);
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
    const current = renderedTable(view, from);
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

function openTableCell(
  view: EditorView,
  sourceFrom: number,
  rowIndex: number,
  column: number,
  point?: CellPoint,
  placement: 'start' | 'end' | 'select' = 'end',
): void {
  const { state } = view;
  const table = tableAt(state, sourceFrom);
  const wrapper = renderedTable(view, sourceFrom);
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
      const current = renderedTable(view, sourceFrom)?.querySelector('table')?.rows[rowIndex]?.cells[column];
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
            const target = renderedTable(view, sourceFrom)?.querySelector('table')?.rows[row]?.cells[col];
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

export function moveTableCell(view: EditorView, direction: 1 | -1): boolean {
  const { state } = view,
    { main } = state.selection;
  if (state.readOnly || view.composing || !main.empty) return false;
  const table = tableAt(state, main.head);
  if (!table) return false;
  const rows = tableRows(state, table);
  const wrapper = renderedTable(view, table.from);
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

function showTableMenu(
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
      const cell = renderedTable(view, table.from)?.querySelector('table')?.rows[focus[0]]?.cells[focus[1]];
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
  const rendered = renderedTable(view, table.from)?.querySelector('table');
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
