/** 管理渲染表格的活动单元格、提交和源码位置映射。 */
import type { EditorView } from '@codemirror/view';

export type CellPoint = { x: number; y: number };

export const openCells = new WeakMap<HTMLElement, (row: number, column: number, point?: CellPoint) => void>();
// 即使焦点尚未离开单元格，保存和切换也必须能同步提交最后一次输入。
export const pendingCells = new WeakMap<
  EditorView,
  { changed: () => boolean; composing: () => boolean; commit: () => void }
>();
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
