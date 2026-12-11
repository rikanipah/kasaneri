/** 编辑器鼠标指针命中检测：光标点检测与文本交互判定。 */
import type { EditorView } from '@codemirror/view';

/** 鼠标点状态：坐标 + 目标元素（rAF 回调内消费）。 */
export interface MousePoint {
  readonly x: number;
  readonly y: number;
  readonly target: Element | null;
}

/** 交互元素判定：链接/按钮/输入/媒体等不再视为“文本光标”。 */
const INTERACTIVE_SELECTOR = 'a:not([data-editor-link]),button,input,textarea,audio,video,.reading-media';

/** 命中检测用 caret API（跨浏览器回退 caretRangeFromPoint）。 */
interface CaretApi {
  caretPositionFromPoint?: (x: number, y: number) => unknown;
  caretRangeFromPoint?: (x: number, y: number) => Range | null;
}

/** 指定坐标是否命中编辑器文本：光标点落在文本节点且命中其矩形。 */
export function hitsText(view: EditorView, point: MousePoint): boolean {
  const document = view.dom.ownerDocument;
  const caretApi = document as unknown as CaretApi;
  const caret = caretApi.caretPositionFromPoint?.(point.x, point.y) as
    | { offsetNode: Node; offset: number }
    | null
    | undefined;
  const legacy = caret ? null : caretApi.caretRangeFromPoint?.(point.x, point.y);
  const node = caret?.offsetNode || legacy?.startContainer;
  const offset = caret?.offset ?? legacy?.startOffset ?? 0;
  if (!node || node.nodeType !== Node.TEXT_NODE || !view.contentDOM.contains(node)) return false;
  const text = node.textContent || '';
  const range = document.createRange();
  for (const index of [offset - 1, offset]) {
    if (index < 0 || index >= text.length) continue;
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    for (const rect of Array.from(range.getClientRects())) {
      if (
        rect.width > 0 &&
        point.x >= rect.left &&
        point.x <= rect.right &&
        point.y >= rect.top &&
        point.y <= rect.bottom
      )
        return true;
    }
  }
  return false;
}

/** 命中处是否有交互元素（链接/控件/媒体）——有则不显示文本光标。 */
export function pointHitsInteractive(point: MousePoint): Element | null {
  return point.target?.closest(INTERACTIVE_SELECTOR) ?? null;
}
