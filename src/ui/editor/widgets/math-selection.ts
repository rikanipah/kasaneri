/** 公式选区高亮：按 DOM 位置换算编辑器坐标并切换 has-math-selection 类。 */
import type { EditorState } from '@codemirror/state';
import type { EditorView } from '@codemirror/view';

/** 公式 DOM 是否与当前编辑选区相交（用于选区高亮与点击选中）。 */
export function paintMathSelection(
  element: HTMLElement,
  state: EditorState,
  view?: EditorView,
  fallbackFrom?: number,
): void {
  let from = fallbackFrom ?? Number(element.dataset.mathFrom);
  const len = Number(element.dataset.mathLen);
  if (view && element.isConnected && Number.isFinite(len)) {
    try {
      const pos = view.posAtDOM(element);
      if (pos >= 0) from = pos + Number(element.dataset.mathLead || 0);
    } catch {}
  }
  const to = Number.isFinite(len) && len > 0 ? from + len : Number(element.dataset.mathTo);
  element.classList.toggle(
    'has-math-selection',
    state.selection.ranges.some(range => !range.empty && range.from < to && range.to > from),
  );
}
