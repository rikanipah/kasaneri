/** 虚拟列表行渲染与行内图标/计数/高亮 DOM 复用。 */
import { t } from '../../core/i18n';
import type { ActionName, ChildrenPage, FolderCounts, TreeNode } from '../../core/model';
import { setIcon } from '../primitives';
import { renderTitleWithMath, type TreeSelection, type TreeType } from './tree-controls';

export interface TreeBranch {
  items: TreeNode[];
  cursor: ChildrenPage['cursor'];
  loaded: boolean;
  loading: boolean;
}
export interface TreeRow {
  node: TreeNode | null;
  parentId: string | null;
  depth: number;
  last: boolean;
  ancestors: boolean[];
  more?: boolean;
}
export interface TreeActions {
  select: (node: TreeNode) => void;
  context: (node: TreeNode | null, event: MouseEvent) => void;
  move: (
    nodes: TreeNode[],
    parentId: string | null,
    peerId?: string,
    allowCardParent?: boolean,
    afterPeer?: boolean,
  ) => void;
  moveAsParent: (nodes: TreeNode[], target: TreeNode) => void;
  rename: (node: TreeNode) => void;
  deselect?: () => void;
  previewOutside?: (drag: { ids: string[]; x: number; y: number } | null) => void;
  dropOutside?: (ids: string[], x: number, y: number) => boolean;
}
export type TreeRequestPayload = {
  parentId?: string | null;
  cursor?: unknown;
  limit?: number;
  id?: string;
  types?: TreeType[];
  maxNodes?: number;
};
export interface DirectoryTreeOptions {
  request?: (action: ActionName, payload?: TreeRequestPayload) => Promise<unknown>;
  open?: (node: TreeNode) => void;
  selectionChanged?: () => void;
  parentFor?: (node: TreeNode) => string | null;
  rowStatus?: (node: TreeNode) => string;
  rowClass?: (node: TreeNode) => string;
  preserveBranchOrder?: boolean;
  branchCreated?: boolean;
  pinnedRootId?: string | null;
  allowCardNesting?: boolean;
}

export interface TreeRenderHost {
  readonly host: HTMLElement;
  readonly layer: HTMLElement;
  readonly rowHeight: number;
  readonly flattened: Array<{
    node: TreeNode | null;
    parentId: string | null;
    depth: number;
    last: boolean;
    ancestors: boolean[];
    more?: boolean;
  }>;
  readonly selection: TreeSelection;
  readonly expanded: Set<string>;
  readonly countsMode: 'fsrs' | 'reading' | 'cards' | 'none';
  readonly counts: Record<string, FolderCounts & { total?: number }>;
  readonly rendered: Map<string, { element: HTMLElement; signature: string }>;
  readonly cache: Map<string, { items: TreeNode[]; cursor: ChildrenPage['cursor']; loaded: boolean; loading: boolean }>;
  maxRowWidth: number;
  readonly actions: { context(node: TreeNode | null, event: MouseEvent): void };
  readonly options: Pick<DirectoryTreeOptions, 'preserveBranchOrder' | 'rowStatus' | 'rowClass'>;
  scrollMetrics(): { scale: number };
  toggle(node: TreeNode): Promise<void>;
  load(parentId: string | null, more?: boolean): Promise<void>;
  flatten(): void;
  bindDragSource(row: HTMLElement, node: TreeNode): void;
}

export function renderTreeRows(host: TreeRenderHost): void {
  const { scale } = host.scrollMetrics();
  const virtualTop = host.host.scrollTop * scale;
  const first = Math.max(0, Math.floor(virtualTop / host.rowHeight) - 8);
  const count = Math.ceil(host.host.clientHeight / host.rowHeight) + 16;
  const baseTop = Math.round(host.host.scrollTop - (virtualTop - first * host.rowHeight));
  host.layer.style.transform = `translateY(${baseTop}px)`;
  const elements: HTMLElement[] = [],
    keep = new Set<string>();
  for (let index = first; index < Math.min(host.flattened.length, first + count); index++) {
    const row = host.flattened[index];
    const key = row.node ? 'node:' + row.node.id : 'more:' + row.parentId;
    const selected = !!row.node && host.selection.includes(row.node.id);
    const status = row.node && host.options.rowStatus?.(row.node);
    const extraClass = (row.node && host.options.rowClass?.(row.node)) || '';
    const signature = JSON.stringify([
      row.depth,
      row.last,
      row.ancestors,
      row.parentId,
      row.node?.title,
      status,
      extraClass,
      row.node?.kind,
      row.node?.hasChildren,
      row.node?.sourceId,
      row.node?.parentId,
      host.expanded.has(row.node?.id || ''),
      row.node?.kind === 'folder' ? [host.countsMode, host.counts[row.node.id]] : null,
    ]);
    const rowTop = (index - first) * host.rowHeight + 'px';
    keep.add(key);
    const previous = host.rendered.get(key);
    if (previous?.signature === signature) {
      previous.element.style.top = rowTop;
      previous.element.classList.toggle('is-active', selected);
      elements.push(previous.element);
      continue;
    }
    const element = document.createElement('div');
    host.rendered.set(key, { element, signature });
    element.className = 'tree-row' + (selected ? ' is-active' : '') + (extraClass ? ' ' + extraClass : '');
    element.style.top = rowTop;
    element.style.paddingLeft = row.depth * 20 + 3 + 'px';
    if (row.depth) {
      row.ancestors.forEach((last, depth) => {
        if (last || depth === 0) return;
        const guide = document.createElement('span');
        guide.className = 'tree-rail';
        guide.style.left = depth * 20 - 7 + 'px';
        element.append(guide);
      });
      const elbow = document.createElement('span');
      elbow.className = 'tree-elbow' + (row.last ? ' is-last' : '');
      elbow.style.left = row.depth * 20 - 7 + 'px';
      element.append(elbow);
    }
    if (row.more) {
      const more = document.createElement('button');
      more.tabIndex = -1;
      more.className = 'tree-more';
      more.textContent = t('加载更多…');
      more.onclick = () => host.load(row.parentId, true).then(() => host.flatten());
      element.append(more);
      elements.push(element);
      continue;
    }
    const node = row.node!;
    element.dataset.id = node.id;
    element.dataset.kind = node.kind;
    const toggle = document.createElement('button');
    toggle.tabIndex = -1;
    toggle.className = 'tree-toggle';
    const expandable = node.kind === 'folder' || node.hasChildren;
    toggle.disabled = !expandable;
    if (expandable) {
      const open = host.expanded.has(node.id);
      toggle.textContent = open ? '−' : '+';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? t('折叠') : t('展开'));
    }
    toggle.onclick = event => {
      event.stopPropagation();
      void host.toggle(node);
    };
    const label = document.createElement('button');
    label.tabIndex = -1;
    label.className = 'tree-label';
    label.title = node.title;
    const badge = document.createElement('span');
    badge.className = 'tree-type tree-type-' + node.kind;
    if (node.kind === 'folder') setIcon(badge, 'folder');
    else badge.textContent = node.kind === 'cloze' ? 'L' : 'T';
    badge.setAttribute('aria-hidden', 'true');
    const text = document.createElement('span');
    text.className = 'tree-name';
    renderTitleWithMath(text, node.title);
    label.append(badge, text);
    if (status) {
      const hint = document.createElement('span');
      hint.className = 'tree-row-status';
      hint.textContent = status;
      label.append(hint);
    }
    if (node.kind === 'folder' && host.countsMode !== 'none') {
      const counts = host.counts[node.id] ?? { new: 0, learning: 0, review: 0, readingDue: 0 };
      const group = document.createElement('span');
      group.className = 'folder-counts';
      const reading = host.countsMode === 'reading';
      const cards = host.countsMode === 'cards';
      const total = counts.total ?? 0;
      group.setAttribute(
        'aria-label',
        cards
          ? t('提取卡 {0} 张', total)
          : reading
            ? t('待办可出 {0}', counts.readingDue)
            : t('新卡 {0}，学习中 {1}，到期复习 {2}', counts.new, counts.learning, counts.review),
      );
      const entries = cards
        ? ([['cards', total]] as const)
        : reading
          ? ([['reading', counts.readingDue]] as const)
          : ([
              ['new', counts.new],
              ['learning', counts.learning],
              ['review', counts.review],
            ] as const);
      for (const [name, value] of entries) {
        const item = document.createElement('span');
        item.className = 'count-' + name + (value === 0 ? ' is-zero' : '');
        item.textContent = String(value);
        group.append(item);
      }
      label.append(group);
    }

    label.onkeydown = event => {
      if (event.key === 'ArrowRight' && expandable && !host.expanded.has(node.id)) void host.toggle(node);
      if (event.key === 'ArrowLeft' && host.expanded.has(node.id)) void host.toggle(node);
    };
    host.bindDragSource(element, node);
    element.oncontextmenu = event => {
      event.preventDefault();
      event.stopPropagation();
      host.actions.context(node, event);
    };
    element.append(toggle, label);
    elements.push(element);
  }
  for (const [key, record] of host.rendered)
    if (!keep.has(key)) {
      record.element.remove();
      host.rendered.delete(key);
    }
  const desired = new Set(elements);
  for (const element of Array.from(host.layer.children)) if (!desired.has(element as HTMLElement)) element.remove();
  let reference = host.layer.firstChild;
  for (const element of elements) {
    if (element === reference) reference = reference.nextSibling;
    else host.layer.insertBefore(element, reference);
  }
}

export function mergeRevealedBranchNode(branch: TreeBranch, node: TreeNode, options: DirectoryTreeOptions): void {
  const position = branch.items.findIndex(item => item.id === node.id);
  if (position === -1) branch.items.push(node);
  else {
    const loaded = branch.items[position];
    if (options.branchCreated) node.branchTime = loaded.branchTime;
    if (loaded.createdTime !== undefined) {
      node.createdTime = loaded.createdTime;
      node.dueAt = loaded.dueAt;
    }
    branch.items[position] = node;
  }
  if (!options.preserveBranchOrder) branch.items.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

export function measureMaxRowWidth(rows: readonly TreeRow[], rowStatus?: (node: TreeNode) => string): number {
  let maxRowWidth = 0;
  for (const row of rows) {
    if (!row.node) continue;
    let textWidth = 0;
    for (const ch of row.node.title) textWidth += ch.charCodeAt(0) > 0x7f ? 14 : 8;
    if (rowStatus) for (const ch of rowStatus(row.node)) textWidth += ch.charCodeAt(0) > 0x7f ? 13 : 7;
    const titleWidth = Math.min(3200, Math.max(120, textWidth + 24));
    const countsWidth = row.node.kind === 'folder' ? 48 : 0;
    maxRowWidth = Math.max(maxRowWidth, row.depth * 20 + titleWidth + 52 + countsWidth);
  }
  return maxRowWidth;
}

const MAX_SCROLL_PX = 16_000_000;

export function computeTreeScrollMetrics(host: HTMLElement, rowCount: number, rowHeight: number) {
  const rawHeight = rowCount * rowHeight;
  const physHeight = Math.min(rawHeight, MAX_SCROLL_PX);
  const clientHeight = host.clientHeight || 0;
  const maxPhys = Math.max(0, physHeight - clientHeight);
  const maxRaw = Math.max(0, rawHeight - clientHeight);
  const scale = rawHeight > MAX_SCROLL_PX && maxPhys > 0 ? maxRaw / maxPhys : 1;
  return { rawHeight, physHeight, scale, maxPhys };
}

export function applyTreeLayout(host: HTMLElement, spacer: HTMLElement, layer: HTMLElement, maxRowWidth: number): void {
  const viewportWidth = Math.max(0, host.clientWidth - 16);
  const width = Math.max(viewportWidth, maxRowWidth);
  spacer.style.width = width + 'px';
  layer.style.width = width + 'px';
}

export function scrollTreeRowIntoView(
  host: HTMLElement,
  flattened: readonly TreeRow[],
  rowHeight: number,
  index: number,
): void {
  const rowTop = index * rowHeight;
  const centered = rowTop - host.clientHeight / 2 + rowHeight / 2;
  const { scale, maxPhys } = computeTreeScrollMetrics(host, flattened.length, rowHeight);
  host.scrollTop = Math.max(0, Math.min(centered / scale, maxPhys));
  const maxLeft = Math.max(0, host.scrollWidth - host.clientWidth);
  host.scrollLeft = Math.max(0, Math.min(flattened[index].depth * 20, maxLeft));
}

export function mountTreeHostDom(
  host: HTMLElement,
  handlers: {
    scheduleRender: () => void;
    clearSelection: () => void;
    clickRow: (id: string, event: MouseEvent) => void;
    contextEmpty: (event: MouseEvent) => void;
    dragMove: (event: PointerEvent) => void;
    dragEnd: (event: PointerEvent) => void;
    dragCancel: (pointerId: number) => void;
  },
): { spacer: HTMLDivElement; layer: HTMLDivElement; dispose: () => void } {
  const spacer = document.createElement('div');
  spacer.className = 'tree-spacer';
  const layer = document.createElement('div');
  layer.className = 'tree-layer';
  host.append(spacer, layer);
  const controller = new AbortController();
  const { signal } = controller;
  host.addEventListener('scroll', handlers.scheduleRender, { signal });
  host.addEventListener(
    'click',
    event => {
      if ((event.target as HTMLElement).closest('.tree-row')) return;
      handlers.clearSelection();
    },
    { signal },
  );
  layer.addEventListener(
    'click',
    event => {
      const target = event.target as HTMLElement;
      if (target.closest('.tree-toggle')) return;
      const id = (target.closest('.tree-row') as HTMLElement | null)?.dataset.id;
      if (id) handlers.clickRow(id, event);
    },
    { signal },
  );
  host.oncontextmenu = event => {
    if ((event.target as HTMLElement).closest('.tree-row')) return;
    event.preventDefault();
    handlers.contextEmpty(event);
  };
  document.addEventListener('pointermove', handlers.dragMove, { signal });
  document.addEventListener('pointerup', handlers.dragEnd, { signal });
  document.addEventListener('pointercancel', event => handlers.dragCancel(event.pointerId), { signal });
  const observer = new ResizeObserver(handlers.scheduleRender);
  observer.observe(host);
  return {
    spacer,
    layer,
    dispose() {
      controller.abort();
      observer.disconnect();
      host.oncontextmenu = null;
    },
  };
}
