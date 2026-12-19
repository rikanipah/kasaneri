/** 指针选区收敛：整段选中时排除尾部换行与尾随空白，避免高亮糊满整片空区。 */
import { BlockType, Direction, layer, RectangleMarker } from '@codemirror/view';
import { EditorSelection, EditorState, type Extension, type Text } from '@codemirror/state';

/** 把端点回收到该行最后一个非空白字符之后；端点落在行首（含上一行换行）时回收到上一行。 */
function trimTo(doc: Text, pos: number): number {
  const line = doc.lineAt(pos);
  const target = pos === line.from && line.number > 1 ? doc.line(line.number - 1) : line;
  return target.from + target.text.replace(/\s+$/, '').length;
}

/** 只收敛鼠标产生的选区，键盘扩选保持原生语义（否则无法跨段选择）。 */
export function trimPointerSelection(): Extension {
  return EditorState.transactionFilter.of(tr => {
    if (!tr.selection || tr.docChanged || !tr.isUserEvent('select.pointer')) return tr;
    let changed = false;
    const ranges = tr.newSelection.ranges.map(range => {
      if (range.empty) return range;
      const end = trimTo(tr.newDoc, range.to);
      if (end <= range.from || end >= range.to) return range;
      changed = true;
      return range.head >= range.anchor
        ? EditorSelection.range(range.anchor, end)
        : EditorSelection.range(end, range.anchor);
    });
    return changed
      ? [tr, { selection: EditorSelection.create(ranges, tr.newSelection.mainIndex), sequential: true }]
      : tr;
  });
}

/** 跨行选区按可见行绘制，换行仅绘制窄条，不延伸到容器边缘。 */
export const lineSelection = layer({
  above: false,
  class: 'reading-line-selection',
  update: update => update.selectionSet || update.docChanged || update.geometryChanged || update.viewportChanged,
  markers(view) {
    const { doc, selection } = view.state;
    if (
      !selection.ranges.some(
        r => !r.empty && (doc.lineAt(r.from).to < r.to || view.lineBlockAt(r.from).type === BlockType.WidgetRange),
      )
    )
      return [];
    const markers: RectangleMarker[] = [];
    const name = 'cm-selectionBackground';
    const width = Math.max(2, parseFloat(getComputedStyle(view.contentDOM).fontSize) * 0.3);
    const scroll = view.scrollDOM.getBoundingClientRect();
    const origin = view.documentTop - scroll.top + view.scrollDOM.scrollTop;
    // 表前后可落光标时，CodeMirror 会把空文字行与表格合成一行。拆开后按实际块绘制。
    const lines = view.viewportLineBlocks.flatMap(block => {
      const parts = block.type;
      return typeof parts === 'number' ? [block] : parts;
    });
    const tables = new Map<number, HTMLElement>();
    for (const wrapper of view.contentDOM.querySelectorAll<HTMLElement>('.reading-rich-markdown')) {
      const table = wrapper.querySelector('table');
      if (table) tables.set(view.posAtDOM(wrapper), table);
    }
    for (const range of selection.ranges) {
      if (range.empty) continue;
      for (const block of lines) {
        if (block.to < range.from) continue;
        if (block.from >= range.to) break;
        const start = Math.max(range.from, block.from);
        const end = Math.min(range.to, block.to);
        if (block.type === BlockType.WidgetRange && start < end) {
          const table = tables.get(block.from);
          if (table) {
            const box = table.getBoundingClientRect();
            const clip = table.closest('.reading-rich-markdown')?.getBoundingClientRect() ?? box;
            const left = Math.max(clip.left, box.left);
            const right = Math.min(clip.right, box.right);
            markers.push(
              new RectangleMarker(
                name + ' reading-selected-table',
                left - scroll.left + view.scrollDOM.scrollLeft,
                box.top - scroll.top + view.scrollDOM.scrollTop,
                Math.max(0, right - left),
                box.height,
              ),
            );
            continue;
          }
          const content = view.contentDOM.getBoundingClientRect();
          markers.push(
            new RectangleMarker(
              name,
              content.left - scroll.left + view.scrollDOM.scrollLeft,
              origin + block.top,
              content.width,
              block.height,
            ),
          );
          continue;
        }
        // 同一视觉行的文字和换行共用行盒，自动折行保留各段原有坐标。
        const single = block.type === BlockType.Text && block.height < view.defaultLineHeight * 1.5;
        const paint = (box: RectangleMarker, left: number, size: number | null) => {
          markers.push(
            new RectangleMarker(
              name,
              left,
              single ? origin + block.top : box.top,
              size,
              single ? block.height : box.height,
            ),
          );
        };
        if (start < end) {
          for (const box of RectangleMarker.forRange(view, name, EditorSelection.range(start, end)))
            paint(box, box.left, box.width);
        }
        if (block.type !== BlockType.Text || block.to >= range.to || doc.lineAt(block.to).to !== block.to) continue;
        const [caret] = RectangleMarker.forRange(view, name, EditorSelection.cursor(block.to, -1));
        if (!caret) continue;
        const rtl = view.textDirectionAt(block.to) === Direction.RTL;
        paint(caret, caret.left - (rtl ? width : 0), width);
      }
    }
    return markers;
  },
});
