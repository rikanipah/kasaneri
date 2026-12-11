/** 选区拖拽：窗口级 dragover/drop/dragend 监听与拖拽状态管理。 */
import type { EditorView } from '@codemirror/view';

export interface SelectionDragState {
  readonly section: 'question' | 'answer';
  readonly from: number;
  readonly to: number;
}

export interface SelectionDragCallbacks {
  readonly sourcePosition: (at: number) => number;
  readonly onSelectionDrag?: (hit: {
    section: 'question' | 'answer';
    from: number;
    to: number;
    x: number;
    y: number;
    phase: 'move' | 'drop' | 'end';
  }) => boolean | undefined;
}

/** 挂载选区拖拽监听；返回释放函数（信号 abort 时自动清理）。 */
export function trackSelectionDrag(
  view: EditorView,
  callbacks: SelectionDragCallbacks,
  signal: AbortSignal,
  getState: () => SelectionDragState | null,
  setState: (state: SelectionDragState | null) => void,
): void {
  const { sourcePosition, onSelectionDrag } = callbacks;
  view.contentDOM.addEventListener(
    'dragstart',
    () => {
      const selection = view.state.selection.main;
      if (selection.from >= selection.to) return;
      if (!view.state.sliceDoc(selection.from, selection.to).trim()) return;
      setState({ section: 'question', from: sourcePosition(selection.from), to: sourcePosition(selection.to) });
    },
    { signal },
  );
  window.addEventListener(
    'dragover',
    event => {
      const current = getState();
      if (!current || !onSelectionDrag) return;
      const hit = onSelectionDrag({ ...current, x: event.clientX, y: event.clientY, phase: 'move' });
      if (hit) {
        event.preventDefault();
        if (event.dataTransfer) {
          const allowed = (event.dataTransfer.effectAllowed || '').toLowerCase();
          event.dataTransfer.dropEffect =
            allowed.includes('link') || allowed === 'all' || allowed === 'uninitialized' ? 'link' : 'copy';
        }
      }
    },
    { capture: true, signal },
  );
  window.addEventListener(
    'drop',
    event => {
      const current = getState();
      if (!current) return;
      setState(null);
      const hit = onSelectionDrag?.({ ...current, x: event.clientX, y: event.clientY, phase: 'drop' });
      if (hit) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    { capture: true, signal },
  );
  window.addEventListener(
    'dragend',
    event => {
      const current = getState();
      if (!current) return;
      setState(null);
      onSelectionDrag?.({ ...current, x: event.clientX, y: event.clientY, phase: 'end' });
    },
    { capture: true, signal },
  );
}
