/** 本机表格显示偏好，独立于 Markdown、编辑历史和同步数据。 */
import { Facet } from '@codemirror/state';
import { liveTableFrom } from './table-dom';
import { richStart } from './table-enhanced';
import { syntaxTree, syntaxTreeAvailable } from '@codemirror/language';
import type { EditorView } from '@codemirror/view';

export const tableLayoutScope = Facet.define<string, string>({ combine: values => values[0] ?? '' });
type Layout = {
  pinned: () => boolean;
  custom: () => boolean;
  toggle: () => void;
  reset: () => void;
  destroy: () => void;
};
export const layouts = new WeakMap<HTMLElement, Layout>();

// 本机只记录摘要。先匹配原位未变的表，再匹配移动的表，最后处理原位编辑。
type Slot = { hash: string; layout?: { pinned: boolean; widths: (number | null)[] } };
function digest(text: string) {
  let a = 2166136261,
    b = 5381;
  for (let i = 0; i < text.length; i++) {
    a = Math.imul(a ^ text.charCodeAt(i), 16777619);
    b = Math.imul(b, 33) ^ text.charCodeAt(i);
  }
  return a.toString(36) + '.' + b.toString(36);
}

function matchSlots(hashes: string[], old: Slot[], complete: boolean): Slot[] {
  const used = new Set<number>();
  const source = hashes.map((h, i) => {
    if (old[i]?.hash !== h) return -1;
    used.add(i);
    return i;
  });
  const available = new Map<string, number[]>();
  for (let i = old.length - 1; i >= 0; i--) {
    if (used.has(i)) continue;
    const h = old[i].hash;
    if (!available.has(h)) available.set(h, []);
    available.get(h)!.push(i);
  }
  hashes.forEach((h, i) => {
    if (source[i] !== -1) return;
    const j = available.get(h)?.pop();
    if (j !== undefined) {
      source[i] = j;
      used.add(j);
    }
  });
  const slots: Slot[] = hashes.map((hash, i) => {
    const j = complete && source[i] < 0 && hashes.length === old.length && !used.has(i) ? i : source[i];
    return { hash, layout: old[j]?.layout };
  });
  // 只解析了文档前缀时，后面的表可能还没挂载，不能丢弃或按位置挪用它们的偏好。
  if (!complete)
    old.forEach((slot, i) => {
      if (!used.has(i)) slots.push(slot);
    });
  return slots;
}

const layoutCache = new WeakMap<EditorView['state'], ReturnType<typeof buildSlots>>();
function tableSlots(view: EditorView, scope: string) {
  const cached = layoutCache.get(view.state);
  if (cached && cached.tree === syntaxTree(view.state)) return cached;
  const store = buildSlots(view, scope);
  layoutCache.set(view.state, store);
  return store;
}

function buildSlots(view: EditorView, scope: string) {
  const { state } = view;
  const top = syntaxTree(state).topNode;
  const nodes = top
    .getChildren('Table')
    .concat(
      top.getChildren('HTMLBlock').filter(n => state.sliceDoc(n.from, n.from + richStart.length).startsWith(richStart)),
    )
    .sort((a, b) => a.from - b.from);
  const hashes = nodes.map(n => digest(state.sliceDoc(n.from, n.to)));
  const key = 'ir.table.layout.v2.' + scope;
  const legacy = 'ir.table.layout.v1.' + scope + '.';
  const complete = syntaxTreeAvailable(state);
  const read = () => {
    const data = localStorage.getItem(key);
    if (!data)
      return hashes.map((hash, i) => ({
        hash,
        layout: JSON.parse(localStorage.getItem(legacy + i) || 'null') || undefined,
      }));
    const old = JSON.parse(data);
    if (!Array.isArray(old) || !old.every(item => typeof item?.hash === 'string')) return [];
    return matchSlots(hashes, old, complete);
  };
  const write = (slots: Slot[], explicit = false) => {
    if (!complete && !explicit) return;
    const data = JSON.stringify(slots);
    if (localStorage.getItem(key) !== data) localStorage.setItem(key, data);
  };
  return { tree: syntaxTree(state), nodes, read, write };
}

export function installTableLayout(wrapper: HTMLElement, view: EditorView, table: HTMLTableElement, from: number) {
  const scope = view.state.facet(tableLayoutScope);
  const head = table.tHead;
  const headers = head?.rows[0]?.cells;
  if (!scope || !head || !headers) return;
  const store = tableSlots(view, scope);
  const index = store.nodes.findIndex(node => node.from === from);
  if (index < 0) return;
  const controller = new AbortController();
  const { signal } = controller;
  let pinned = false;
  const widths = new Map<number, number>();
  try {
    const slots = store.read();
    const saved = slots[index]?.layout;
    if (saved && !view.state.readOnly) store.write(slots);
    pinned = saved?.pinned === true;
    if (Array.isArray(saved?.widths) && saved.widths.length === headers.length) {
      saved.widths.forEach((width: unknown, i: number) => {
        if (typeof width === 'number' && Number.isFinite(width) && width >= 24 && width <= 2400) widths.set(i, width);
      });
    }
  } catch {}
  function save() {
    try {
      // 解析推进或表前文字变化后，挂件可能仍被复用。按当前文档重新定位。
      const current = tableSlots(view, scope);
      const position = liveTableFrom(view, wrapper, from);
      const target = current.nodes.findIndex(node => node.from === position);
      if (target < 0) return;
      const slots = current.read();
      slots[target].layout =
        !pinned && !widths.size ? undefined : { pinned, widths: Array.from(headers!, (_, i) => widths.get(i) ?? null) };
      current.write(slots, true);
    } catch {}
  }
  const size = (column: number, width?: number) => {
    const header = headers[column];
    if (width === undefined) {
      header.style.removeProperty('--md-cell-width');
      header.classList.remove('md-sized');
    } else {
      header.style.setProperty('--md-cell-width', width + 'px');
      header.classList.add('md-sized');
    }
    for (const row of table.tBodies[0]?.rows ?? []) {
      const td = row.cells[column];
      if (!td || td.colSpan !== 1) continue;
      if (width === undefined) {
        td.style.removeProperty('--md-cell-width');
        td.classList.remove('md-sized');
      } else {
        td.style.setProperty('--md-cell-width', width + 'px');
        td.classList.add('md-sized');
      }
    }
  };
  for (const [i, w] of widths) size(i, w);
  const observer = new MutationObserver(() => {
    for (const [i, w] of widths) size(i, w);
  });
  if (table.tBodies[0]) observer.observe(table.tBodies[0], { childList: true });
  // 横向滚动由表格外壳负责，纵向滚动来自编辑器。只移动原表头，避免复制可编辑节点。
  let frame = 0;
  const sync = () => {
    frame = 0;
    if (!pinned || !wrapper.isConnected) return;
    const box = table.getBoundingClientRect();
    const delta = Math.max(
      0,
      Math.min(view.scrollDOM.getBoundingClientRect().top - box.top, box.height - head.offsetHeight),
    );
    head.style.transform = 'translateY(' + delta + 'px)';
  };
  const schedule = () => {
    if (pinned && !frame) frame = requestAnimationFrame(sync);
  };
  const resize = new ResizeObserver(schedule);
  const pin = () => {
    head.classList.toggle('md-pinned', pinned);
    if (pinned) {
      resize.observe(table);
      resize.observe(view.scrollDOM);
      schedule();
    } else {
      resize.disconnect();
      head.style.removeProperty('transform');
    }
  };
  pin();
  view.scrollDOM.addEventListener('scroll', schedule, { passive: true, signal });
  layouts.set(wrapper, {
    pinned: () => pinned,
    custom: () => widths.size > 0,
    toggle: () => {
      pinned = !pinned;
      pin();
      save();
    },
    reset: () => {
      for (const i of widths.keys()) size(i);
      widths.clear();
      save();
      view.requestMeasure();
    },
    destroy: () => {
      controller.abort();
      observer.disconnect();
      resize.disconnect();
      cancelAnimationFrame(frame);
      layouts.delete(wrapper);
    },
  });
  if (view.state.readOnly) return;
  let drag: { id: number; column: number; start: number; width: number; next: number } | undefined;
  const edge = (e: MouseEvent) => {
    const h = (e.target as Element).closest('th');
    if (!h || !head.contains(h) || (e.target as Element).closest('button')) return;
    const box = h.getBoundingClientRect();
    return Math.abs(box.right - e.clientX) <= 5 ? h : undefined;
  };
  const updateWidth = (x: number) => {
    if (!drag || (x === drag.start && drag.next === drag.width)) return;
    const width = Math.round(
      Math.max(parseFloat(getComputedStyle(head).fontSize) * 3, Math.min(2400, drag.width + x - drag.start)),
    );
    if (width === drag.next) return;
    drag.next = width;
    size(drag.column, width);
  };
  head.addEventListener(
    'pointermove',
    e => {
      if (!drag) {
        head.classList.toggle('md-resizable', !!edge(e));
        return;
      }
      if (e.pointerId !== drag.id) return;
      updateWidth(e.clientX);
    },
    { signal },
  );
  head.addEventListener(
    'pointerdown',
    e => {
      const h = edge(e);
      if (!h || e.button !== 0 || view.state.readOnly) return;
      e.preventDefault();
      e.stopPropagation();
      const width = h.getBoundingClientRect().width;
      drag = { id: e.pointerId, column: h.cellIndex, start: e.clientX, width, next: width };
      head.setPointerCapture(e.pointerId);
    },
    { capture: true, signal },
  );
  head.addEventListener(
    'pointerup',
    e => {
      if (!drag || drag.id !== e.pointerId) return;
      updateWidth(e.clientX);
      if (drag.width !== drag.next) {
        widths.set(drag.column, drag.next);
        save();
        view.requestMeasure();
      }
      drag = undefined;
    },
    { signal },
  );
  head.addEventListener(
    'lostpointercapture',
    () => {
      if (drag) size(drag.column, widths.get(drag.column));
      drag = undefined;
    },
    { signal },
  );
}
