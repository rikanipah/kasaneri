/** 呈现待办树，处理分支展开、选中、拖动及菜单。 */
import { t } from '../../core/i18n';
import type { ActionName, ChildrenPage, DirectoryBranch, TreeNode, FolderCounts } from '../../core/model';
import { setIcon } from '../primitives';
import { renderTitleWithMath, sortTreeRows, TreeSelection, updateTreeToggle, type TreeType } from './tree-controls';

interface Branch {
  items: TreeNode[];
  cursor: ChildrenPage['cursor'];
  loaded: boolean;
  loading: boolean;
}
interface Row {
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
export interface DirectoryTreeOptions {
  request?: (action: ActionName, payload: any) => Promise<any>;
  open?: (node: TreeNode) => void;
  selectionChanged?: () => void;
  parentFor?: (node: TreeNode) => string | null;
  preserveBranchOrder?: boolean;
  pinnedRootId?: string | null;
  allowCardNesting?: boolean;
}
export class DirectoryTree {
  private cache = new Map<string, Branch>();
  private expanded = new Set<string>();
  private flattened: Row[] = [];
  private spacer: HTMLDivElement;
  private layer: HTMLDivElement;
  private readonly selection = new TreeSelection();
  private pendingFrame = 0;
  private dragged: TreeNode[] = [];
  private pointer: { x: number; y: number; node: TreeNode; dragging: boolean; pointerId: number } | null = null;
  private outsideIds: string[] = [];
  private rendered = new Map<string, { element: HTMLElement; signature: string }>();
  private countsMode: 'fsrs' | 'reading' | 'cards' | 'none' = 'fsrs';
  private counts: Record<string, FolderCounts & { total?: number }> = {};
  private maxRowWidth = 0;
  private types: TreeType[] = [];
  private generation = 0;

  private static readonly doubleClickDelay = 600;
  private static readonly maxScrollPx = 16_000_000;
  private lastClick: { id: string; at: number } = { id: '', at: 0 };
  private lastToggle: { id: string; at: number } = { id: '', at: 0 };
  readonly rowHeight = 28;
  readonly nodes = new Map<string, TreeNode>();

  constructor(
    readonly host: HTMLElement,
    readonly actions: TreeActions,
    private readonly expandButton: HTMLButtonElement,
    private readonly options: DirectoryTreeOptions = {},
  ) {
    this.spacer = document.createElement('div');
    this.spacer.className = 'tree-spacer';
    this.layer = document.createElement('div');
    this.layer.className = 'tree-layer';
    host.append(this.spacer, this.layer);
    host.addEventListener('scroll', () => this.scheduleRender());
    host.addEventListener('click', event => {
      if ((event.target as HTMLElement).closest('.tree-row')) return;
      this.clearSelection();
    });

    const clickRow = (event: MouseEvent) => {
      const target = event.target as HTMLElement;
      if (target.closest('.tree-toggle')) return;
      const row = target.closest('.tree-row') as HTMLElement | null;
      const node = row?.dataset.id ? this.nodes.get(row.dataset.id) : undefined;
      if (node) this.rowClick(node, event);
    };
    this.layer.addEventListener('click', clickRow);
    host.oncontextmenu = event => {
      if ((event.target as HTMLElement).closest('.tree-row')) return;
      event.preventDefault();
      actions.context(null, event);
    };

    document.addEventListener('pointermove', event => this.dragMove(event));
    document.addEventListener('pointerup', event => this.dragEnd(event));
    document.addEventListener('pointercancel', () => this.dragCancel());
    new ResizeObserver(() => this.scheduleRender()).observe(host);
  }

  private scheduleRender(): void {
    if (!this.pendingFrame)
      this.pendingFrame = requestAnimationFrame(() => {
        this.pendingFrame = 0;
        this.layout();
        this.render();
      });
  }

  private request<T = unknown>(action: ActionName, payload: any): Promise<T> {
    return (this.options.request ?? window.reading.request)(action, payload);
  }
  selectionIds(): string[] {
    return [...this.nodes.keys()].filter(id => this.selection.includes(id));
  }
  private key(parentId: string | null): string {
    return parentId || '$root';
  }

  async initialize(): Promise<void> {
    await this.load(null);
    this.flatten();
  }
  selectedNode(): TreeNode | null {
    return this.selection.anchor ? this.nodes.get(this.selection.anchor) || null : null;
  }
  selectNode(id: string): void {
    if (this.options.allowCardNesting === false && !this.nodes.has(id)) return;
    if (this.selection.anchor !== id) this.selection.select(id);
    this.render();
  }
  clearSelection(): void {
    this.selection.select(null);
    this.lastClick = { id: '', at: 0 };
    this.render();
    this.actions.deselect?.();
  }
  selectedForMove(node: TreeNode): TreeNode[] {
    if (!this.selection.includes(node.id)) return [node];
    return this.flattened.flatMap(({ node }) => (node && this.selection.includes(node.id) ? [node] : []));
  }
  selectMany(ids: string[]): void {
    this.selection.selectMany(ids);
    this.render();
  }
  hasExpandedBranches(): boolean {
    return this.flattened.some(({ node }) => node !== null && this.expanded.has(node.id));
  }
  setCounts(counts: Record<string, FolderCounts & { total?: number }>): void {
    this.counts = counts;
    this.render();
  }
  setCountsMode(mode: 'fsrs' | 'reading' | 'cards' | 'none'): void {
    if (this.countsMode === mode) return;
    this.countsMode = mode;
    this.render();
  }
  async setTypes(types: TreeType[]): Promise<void> {
    this.types = [...new Set(types.filter(type => ['topic', 'material', 'cloze'].includes(type)))];
    await this.reset();
  }
  async reset(): Promise<void> {
    this.generation++;
    const generation = this.generation;
    const open = [...this.expanded];
    this.cache.clear();
    this.nodes.clear();
    await this.load(null);
    if (generation !== this.generation) return;
    if (open.length) {
      const batchSize = 16;
      for (let i = 0; i < open.length; i += batchSize) {
        await Promise.all(open.slice(i, i + batchSize).map(id => this.load(id)));
        if (generation !== this.generation) return;
      }
      for (const id of open) {
        if (!this.nodes.has(id)) this.expanded.delete(id);
      }
    }
    this.flatten();
    if (this.selection.anchor) await this.reveal(this.selection.anchor);
  }

  async expandAll(maxRows = Infinity): Promise<void> {
    const maxNodes = Number.isFinite(maxRows) ? Math.max(Math.floor(maxRows) * 2, 50000) : 50000;
    if (!(await this.loadAllBranches(maxNodes))) return;
    const roots = this.cache.get(this.key(null))?.items ?? [];
    const visible = [...roots];
    for (let at = 0; at < visible.length; at++) {
      const node = visible[at];
      const children = this.cache.get(this.key(node.id))?.items;
      if (
        !node.hasChildren ||
        !children?.length ||
        (!this.expanded.has(node.id) && visible.length + children.length > maxRows)
      )
        continue;
      this.expanded.add(node.id);
      for (const child of children) visible.push(child);
    }
    this.flatten();
  }

  collapseAll(): void {
    this.expanded.clear();
    this.flatten();
  }

  private async loadAllBranches(maxNodes?: number): Promise<boolean> {
    const generation = this.generation;
    const branches = await this.request<DirectoryBranch[]>('directoryBranches', {
      types: this.types,
      ...(maxNodes ? { maxNodes } : {}),
    });
    if (generation !== this.generation) return false;
    this.generation++;
    const previousNodes = new Map(this.nodes);
    this.cache.clear();
    this.nodes.clear();
    this.cache.set(this.key(null), { items: [], cursor: null, loaded: true, loading: false });
    for (const { parentId, items } of branches) {
      this.cache.set(this.key(parentId), { items, cursor: null, loaded: true, loading: false });
      for (const node of items) {
        const previous = previousNodes.get(node.id);
        if (previous && !previous.hasChildren && node.hasChildren) this.expanded.add(node.id);
        this.nodes.set(node.id, node);
      }
    }
    return true;
  }

  private rowClick(node: TreeNode, event: MouseEvent): void {
    if (event.shiftKey) {
      this.lastClick = { id: '', at: 0 };
      if (
        this.selection.extend(
          this.flattened.flatMap(row => (row.node ? [row.node.id] : [])),
          node.id,
        )
      ) {
        this.render();
        this.options.selectionChanged?.();
        return;
      }
    }
    if (event.ctrlKey || event.metaKey) {
      this.lastClick = { id: '', at: 0 };
      this.selection.toggle(node.id);
      this.render();
      this.options.selectionChanged?.();
      return;
    }
    const now = Date.now();
    const sameRow = this.lastClick.id === node.id && now - this.lastClick.at < DirectoryTree.doubleClickDelay;
    this.lastClick = { id: node.id, at: now };
    const twice = sameRow && event.detail >= 2 && event.detail % 2 === 0;
    if (!twice) {
      this.focusRow(node);
      return;
    }
    if (this.options.open) {
      this.options.open(node);
      return;
    }

    if (this.lastToggle.id === node.id && now - this.lastToggle.at < 250) return;
    this.lastToggle = { id: node.id, at: now };
    if (node.kind === 'folder' || node.hasChildren) void this.toggle(node);
  }

  private focusRow(node: TreeNode): void {
    this.selection.select(node.id);
    this.render();
    this.actions.select(node);
  }

  private async load(parentId: string | null, more = false): Promise<void> {
    const key = this.key(parentId);
    const branch = this.cache.get(key) || { items: [], cursor: null, loaded: false, loading: false };
    if (branch.loading || (!more && branch.loaded)) return;
    branch.loading = true;
    this.cache.set(key, branch);
    const generation = this.generation;
    try {
      const merged = new Map((more ? branch.items : []).map(node => [node.id, node]));
      let cursor = more ? branch.cursor : null;
      do {
        const page: ChildrenPage = await this.request('children', { parentId, cursor, limit: 250, types: this.types });
        if (generation !== this.generation) return;
        for (const node of page.items) merged.set(node.id, node);
        cursor = page.cursor;
      } while (cursor);
      for (const old of branch.items) {
        if (!merged.has(old.id) && this.nodes.get(old.id) === old) this.nodes.delete(old.id);
      }
      branch.items = [...merged.values()];
      if (!this.options.preserveBranchOrder)
        branch.items.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
      for (const node of branch.items) this.nodes.set(node.id, node);
      branch.cursor = null;
      branch.loaded = true;
    } finally {
      branch.loading = false;
    }
  }

  async toggle(node: TreeNode): Promise<void> {
    if (this.expanded.delete(node.id)) {
      this.flatten();
      return;
    }
    this.expanded.add(node.id);
    this.flatten();
    try {
      await this.load(node.id);
    } finally {
      this.flatten();
    }
  }

  async refreshOpenBranches(): Promise<void> {
    await this.refresh([
      null,
      ...this.flattened.flatMap(row => (row.node && this.expanded.has(row.node.id) ? [row.node.id] : [])),
    ]);
  }

  async refresh(parentIds: Array<string | null>, expandId?: string): Promise<void> {
    if (expandId) this.expanded.add(expandId);

    const branches = new Set(parentIds);

    for (const id of parentIds) {
      const node = id ? this.nodes.get(id) : undefined;
      if (node) branches.add(node.parentId);
    }
    for (const parentId of branches) {
      const cachedParent = typeof parentId === 'string' ? this.nodes.get(parentId) : undefined;
      if (parentId && cachedParent && !cachedParent.hasChildren) this.expanded.add(parentId);
      const branch = this.cache.get(this.key(parentId));
      if (!branch && parentId && !this.expanded.has(parentId)) continue;
      if (branch) branch.loaded = false;
      await this.load(parentId);
    }
    this.flatten();
  }

  async reveal(id: string): Promise<void> {
    const generation = this.generation;
    const path = await this.request<TreeNode[]>('directoryPath', { id, types: this.types });
    if (generation !== this.generation) return;
    if (!path.length) {
      if (this.selection.anchor === id) this.clearSelection();
      return;
    }
    let parentId: string | null = null;
    for (const node of path) {
      await this.load(parentId);
      if (generation !== this.generation) return;
      const branch = this.cache.get(this.key(parentId))!;
      const position = branch.items.findIndex(item => item.id === node.id);
      if (position === -1) branch.items.push(node);
      else branch.items[position] = node;
      if (!this.options.preserveBranchOrder)
        branch.items.sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
      this.nodes.set(node.id, node);
      if (node.id !== id) this.expanded.add(node.id);
      parentId = node.id;
    }
    if (this.selection.anchor !== id) this.selection.select(id);
    this.flatten();
    const at = this.flattened.findIndex(row => row.node?.id === id);
    if (at >= 0) {
      const rowTop = at * this.rowHeight;
      const centered = rowTop - this.host.clientHeight / 2 + this.rowHeight / 2;
      const { scale, maxPhys } = this.scrollMetrics();
      this.host.scrollTop = Math.max(0, Math.min(centered / scale, maxPhys));

      const maxLeft = Math.max(0, this.host.scrollWidth - this.host.clientWidth);
      this.host.scrollLeft = Math.max(0, Math.min(this.flattened[at].depth * 20, maxLeft));
      this.render();

      requestAnimationFrame(() => this.render());
    }
  }

  update(node: TreeNode): void {
    if (this.options.allowCardNesting === false) {
      const projected = this.nodes.get(node.id);
      if (!projected || projected.kind !== node.kind) return;
      node = { ...projected, title: node.title };
    }
    this.nodes.set(node.id, node);
    for (const branch of this.cache.values()) {
      const at = branch.items.findIndex(item => item.id === node.id);
      if (at >= 0) branch.items[at] = node;
    }
    this.flatten();
  }

  private flatten(): void {
    const result: Row[] = [];

    const pinned = this.options.pinnedRootId === undefined ? 'folder:unfiled' : this.options.pinnedRootId;
    const branchRows = (id: string | null) =>
      sortTreeRows(this.cache.get(this.key(id))?.items ?? [], id === null ? pinned : null, node => node.hasChildren);
    const stack = [
      { parentId: null as string | null, depth: 0, ancestors: [] as boolean[], index: 0, items: branchRows(null) },
    ];
    while (stack.length) {
      const frame = stack[stack.length - 1],
        branch = this.cache.get(this.key(frame.parentId)),
        items = frame.items;
      if (frame.index >= items.length) {
        stack.pop();
        continue;
      }
      const node = items[frame.index++],
        last = frame.index === items.length && !branch?.cursor;
      result.push({ node, parentId: frame.parentId, depth: frame.depth, last, ancestors: frame.ancestors });
      if (node.kind !== 'folder' && !node.hasChildren) this.expanded.delete(node.id);
      if (this.expanded.has(node.id))
        stack.push({
          parentId: node.id,
          depth: frame.depth + 1,
          ancestors: [...frame.ancestors, last],
          index: 0,
          items: branchRows(node.id),
        });
    }
    this.flattened = result;
    updateTreeToggle(this.expandButton, (this.host.closest('details')?.open ?? true) && this.hasExpandedBranches());
    this.maxRowWidth = 0;
    for (const row of result) {
      if (!row.node) continue;
      let textWidth = 0;
      for (const ch of row.node.title) textWidth += ch.charCodeAt(0) > 0x7f ? 14 : 8;
      const titleWidth = Math.min(3200, Math.max(120, textWidth + 24));
      const countsWidth = row.node.kind === 'folder' ? 48 : 0;
      this.maxRowWidth = Math.max(this.maxRowWidth, row.depth * 20 + titleWidth + 52 + countsWidth);
    }
    const { physHeight } = this.scrollMetrics();
    this.spacer.style.height = physHeight + 'px';
    this.layout();
    this.render();
  }

  private scrollMetrics() {
    const rawHeight = this.flattened.length * this.rowHeight;
    const physHeight = Math.min(rawHeight, DirectoryTree.maxScrollPx);
    const clientHeight = this.host.clientHeight || 0;
    const maxPhys = Math.max(0, physHeight - clientHeight);
    const maxRaw = Math.max(0, rawHeight - clientHeight);
    const scale = rawHeight > DirectoryTree.maxScrollPx && maxPhys > 0 ? maxRaw / maxPhys : 1;
    return { rawHeight, physHeight, scale, maxPhys };
  }

  private layout(): void {
    const viewportWidth = Math.max(0, this.host.clientWidth - 16);
    const width = Math.max(viewportWidth, this.maxRowWidth);
    this.spacer.style.width = width + 'px';
    this.layer.style.width = width + 'px';
  }

  private render(): void {
    const { scale } = this.scrollMetrics();
    const virtualTop = this.host.scrollTop * scale;
    const first = Math.max(0, Math.floor(virtualTop / this.rowHeight) - 8);
    const count = Math.ceil(this.host.clientHeight / this.rowHeight) + 16;
    const baseTop = Math.round(this.host.scrollTop - (virtualTop - first * this.rowHeight));
    this.layer.style.transform = `translateY(${baseTop}px)`;
    const elements: HTMLElement[] = [],
      keep = new Set<string>();
    for (let index = first; index < Math.min(this.flattened.length, first + count); index++) {
      const row = this.flattened[index];
      const key = row.node ? 'node:' + row.node.id : 'more:' + row.parentId;
      const selected = !!row.node && this.selection.includes(row.node.id);
      const signature = JSON.stringify([
        row.depth,
        row.last,
        row.ancestors,
        row.parentId,
        row.node?.title,
        row.node?.kind,
        row.node?.hasChildren,
        row.node?.sourceId,
        row.node?.parentId,
        this.expanded.has(row.node?.id || ''),
        row.node?.kind === 'folder' ? [this.countsMode, this.counts[row.node.id]] : null,
      ]);
      const rowTop = (index - first) * this.rowHeight + 'px';
      keep.add(key);
      const previous = this.rendered.get(key);
      if (previous?.signature === signature) {
        previous.element.style.top = rowTop;
        previous.element.classList.toggle('is-active', selected);
        elements.push(previous.element);
        continue;
      }
      const element = document.createElement('div');
      this.rendered.set(key, { element, signature });
      element.className = 'tree-row' + (selected ? ' is-active' : '');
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
        more.onclick = () => this.load(row.parentId, true).then(() => this.flatten());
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
        const open = this.expanded.has(node.id);
        toggle.textContent = open ? '−' : '+';
        toggle.setAttribute('aria-expanded', String(open));
        toggle.setAttribute('aria-label', open ? t('折叠') : t('展开'));
      }
      toggle.onclick = event => {
        event.stopPropagation();
        void this.toggle(node);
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
      if (node.kind === 'folder' && this.countsMode !== 'none') {
        const counts = this.counts[node.id] ?? { new: 0, learning: 0, review: 0, readingDue: 0 };
        const group = document.createElement('span');
        group.className = 'folder-counts';
        const reading = this.countsMode === 'reading';
        const cards = this.countsMode === 'cards';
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
        if (event.key === 'ArrowRight' && expandable && !this.expanded.has(node.id)) void this.toggle(node);
        if (event.key === 'ArrowLeft' && this.expanded.has(node.id)) void this.toggle(node);
      };
      this.bindDragSource(element, node);
      element.oncontextmenu = event => {
        event.preventDefault();
        event.stopPropagation();
        this.actions.context(node, event);
      };
      element.append(toggle, label);
      elements.push(element);
    }
    for (const [key, record] of this.rendered)
      if (!keep.has(key)) {
        record.element.remove();
        this.rendered.delete(key);
      }
    const desired = new Set(elements);
    for (const element of Array.from(this.layer.children)) if (!desired.has(element as HTMLElement)) element.remove();
    let reference = this.layer.firstChild;
    for (const element of elements) {
      if (element === reference) reference = reference.nextSibling;
      else this.layer.insertBefore(element, reference);
    }
  }
  private bindDragSource(row: HTMLElement, node: TreeNode): void {
    row.addEventListener('pointerdown', event => {
      if (event.button !== 0 || event.isPrimary === false) return;

      if ((event.target as HTMLElement).closest('.tree-toggle')) return;
      this.pointer = { x: event.clientX, y: event.clientY, node, dragging: false, pointerId: event.pointerId };
    });
  }

  private dragMove(event: PointerEvent): void {
    const pointer = this.pointer;
    if (!pointer) return;
    if (!pointer.dragging) {
      if (Math.hypot(event.clientX - pointer.x, event.clientY - pointer.y) < 4) return;
      pointer.dragging = true;
      this.dragged = this.selectedForMove(pointer.node);
      if (this.actions.dropOutside) this.outsideIds = this.cardsForOutsideDrop();
      document.body.classList.add('is-dragging-tree');
    }
    event.preventDefault();
    this.paintDropTarget(event.clientX, event.clientY);
    if (this.outsideIds.length)
      this.actions.previewOutside?.({ ids: this.outsideIds, x: event.clientX, y: event.clientY });
  }

  private dragEnd(event: PointerEvent): void {
    const pointer = this.pointer;
    this.pointer = null;
    this.clearDropPaint();
    document.body.classList.remove('is-dragging-tree');
    if (!pointer?.dragging) return;
    const drop = this.dropAt(event.clientX, event.clientY);
    const nodes = this.dragged;
    const cards = this.outsideIds;
    this.dragged = [];
    this.outsideIds = [];
    if (cards.length) this.actions.previewOutside?.(null);
    if (!drop || !nodes.length) {
      if (cards.length) this.actions.dropOutside?.(cards, event.clientX, event.clientY);
      return;
    }
    if (drop.zone === 'parent' && drop.target) this.actions.moveAsParent(nodes, drop.target);
    else this.actions.move(nodes, drop.parentId, drop.peerId, drop.allowCardParent, drop.after);
  }

  private dragCancel(): void {
    this.pointer = null;
    this.dragged = [];
    if (this.outsideIds.length) this.actions.previewOutside?.(null);
    this.outsideIds = [];
    this.clearDropPaint();
    document.body.classList.remove('is-dragging-tree');
  }

  private cardsForOutsideDrop(): string[] {
    const dragged = new Set(this.dragged.map(node => node.id));
    const parentOf = new Map(this.flattened.flatMap(({ node }) => (node ? [[node.id, node.parentId] as const] : [])));
    const underDragged = (node: TreeNode) => {
      let parent = node.parentId;
      for (let guard = 0; parent && guard < 64; guard++) {
        if (dragged.has(parent)) return true;
        parent = parentOf.get(parent) ?? null;
      }
      return false;
    };
    return this.dragged.filter(node => node.kind !== 'folder' && !underDragged(node)).map(node => node.id);
  }

  private dropTargetAt(
    x: number,
    y: number,
  ): {
    zone: 'parent' | 'sibling' | 'child';
    target: TreeNode;
    parentId: string | null;
    peerId?: string;
    after: boolean;
    allowCardParent: boolean;
    row?: HTMLElement;
  } | null {
    const element = document.elementFromPoint(x, y) as HTMLElement | null;
    const row = element?.closest('.tree-row') as HTMLElement | null;
    if (!row || !row.dataset.id || !this.host.contains(row)) return null;
    const target = this.nodes.get(row.dataset.id);
    if (!target) return null;
    if (!this.dragged.length || this.dragged.some(node => node.id === target.id)) return null;

    if (this.isDraggedBranch(target)) return null;
    const folder = target.kind === 'folder';
    const bounds = row.getBoundingClientRect();
    const offset = bounds.height ? (y - bounds.top) / bounds.height : 0.5;
    if (this.options.allowCardNesting === false) {
      if (this.dragged.some(node => node.id === this.options.pinnedRootId)) return null;
      const containers = this.dragged.filter(node => node.kind === 'folder').length;
      if (containers && containers !== this.dragged.length) return null;
      if (!folder)
        return containers
          ? null
          : {
              zone: 'sibling',
              target,
              parentId: target.parentId,
              peerId: target.id,
              after: offset >= 0.5,
              allowCardParent: false,
              row,
            };
      if (!containers || offset > 0.75)
        return { zone: 'child', target, parentId: target.id, after: false, allowCardParent: false, row };
      return {
        zone: 'sibling',
        target,
        parentId: target.parentId,
        peerId: target.id,
        after: target.id === this.options.pinnedRootId || offset >= 0.5,
        allowCardParent: false,
        row,
      };
    }
    let zone: 'parent' | 'sibling' | 'child' = offset < 0.25 ? 'parent' : offset > 0.75 ? 'child' : 'sibling';

    if (zone === 'parent' && (this.dragged.length !== 1 || (folder && this.dragged[0].kind !== 'folder')))
      zone = 'sibling';
    if (zone === 'sibling') {
      const parent = target.parentId ? this.nodes.get(target.parentId) : null;
      const allowCardParent = this.dragged.every(node => node.kind !== 'folder');
      if (parent && parent.kind !== 'folder' && !allowCardParent) return null;
      const peerId = target.id;
      return { zone, target, parentId: target.parentId, peerId, after: false, allowCardParent, row };
    }
    if (zone === 'child') {
      if (!folder && this.dragged.some(node => node.kind === 'folder')) return null;
      return { zone, target, parentId: target.id, after: false, allowCardParent: !folder, row };
    }
    return { zone, target, parentId: target.parentId, peerId: target.id, after: false, allowCardParent: false, row };
  }

  private isDraggedBranch(target: TreeNode): boolean {
    const ids = new Set(this.dragged.map(node => node.id));
    let cursor: TreeNode | undefined = target;
    while (cursor) {
      if (ids.has(cursor.id)) return true;
      const parentId: string | null = this.options.parentFor ? this.options.parentFor(cursor) : cursor.parentId;
      cursor = parentId ? this.nodes.get(parentId) : undefined;
    }
    return false;
  }

  private paintDropTarget(x: number, y: number): void {
    this.clearDropPaint();
    const drop = this.dropTargetAt(x, y);
    if (!drop) {
      if (this.canDropAtRoot(x, y)) this.host.classList.add('drop-root');
      return;
    }
    const row = drop.row;
    if (!row) return;
    row.classList.add(
      drop.zone === 'parent'
        ? 'is-before-drop-target'
        : drop.zone === 'child'
          ? 'is-list-drop-target'
          : 'is-drop-target',
    );
  }

  private dropAt(
    x: number,
    y: number,
  ): {
    zone: 'parent' | 'sibling' | 'child';
    target?: TreeNode;
    parentId: string | null;
    peerId?: string;
    after: boolean;
    allowCardParent: boolean;
  } | null {
    const drop = this.dropTargetAt(x, y);
    if (drop) return drop;
    if (this.canDropAtRoot(x, y)) return { zone: 'sibling', parentId: null, after: false, allowCardParent: false };
    return null;
  }

  private canDropAtRoot(x: number, y: number): boolean {
    if (!this.dragged.length || !this.dragged.every(node => node.kind === 'folder') || !this.overHost(x, y))
      return false;
    if (this.options.allowCardNesting !== false) return true;
    const row = document.elementFromPoint(x, y)?.closest('.tree-row[data-id]');
    return !this.dragged.some(node => node.id === this.options.pinnedRootId) && !(row && this.host.contains(row));
  }

  private overHost(x: number, y: number): boolean {
    const bounds = this.host.getBoundingClientRect();
    return x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
  }

  private clearDropPaint(): void {
    this.host.classList.remove('drop-root');
    for (const row of Array.from(
      this.layer.querySelectorAll<HTMLElement>('.is-drop-target,.is-before-drop-target,.is-list-drop-target'),
    ))
      row.classList.remove('is-drop-target', 'is-before-drop-target', 'is-list-drop-target');
  }
}
