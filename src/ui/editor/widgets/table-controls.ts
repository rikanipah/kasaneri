/** 表格列拖拽控制条：表头 grip + 列移动 + 落点高亮。 */
import { t } from '../../../core/i18n';
import { isolateHistory } from '@codemirror/commands';
import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';
import type { SyntaxNode } from '@lezer/common';
import { columnChanges } from './table-column';
import { tableAt } from './table-source';
import { commitActiveCell, liveTableFrom } from './table-dom';

/** 给渲染表格套上控制条并装配表头列拖拽（移动/键盘）。 */
export function tableControls(wrapper: HTMLElement, view: EditorView, sourceFrom: number) {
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

/** 表格分块渲染的挂起刷新（editRenderedTable 注入）。 */
export const tableFlushers = new WeakMap<HTMLElement, () => void>();
