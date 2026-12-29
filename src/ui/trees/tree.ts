/** 呈现待办树，处理分支展开、选中、拖动及菜单。 */
import type { ActionName, ChildrenPage, DirectoryBranch, TreeNode, FolderCounts } from '../../core/model';
import { flattenBranches } from './tree-order';
import { TreeSelection, updateTreeToggle, type TreeType } from './tree-controls';
import type { TreeOrder } from './tree-sort';
import { TreeDragController } from './tree-drag';
import {
  applyTreeLayout,
  computeTreeScrollMetrics,
  measureMaxRowWidth,
  mergeRevealedBranchNode,
  mountTreeHostDom,
  renderTreeRows,
  scrollTreeRowIntoView,
  type DirectoryTreeOptions,
  type TreeActions,
  type TreeBranch as Branch,
  type TreeRenderHost,
  type TreeRequestPayload,
  type TreeRow as Row,
} from './tree-render';
export type { DirectoryTreeOptions, TreeActions };
export class DirectoryTree {
  private cache = new Map<string, Branch>();
  private expanded = new Set<string>();
  private flattened: Row[] = [];
  private spacer: HTMLDivElement;
  private layer: HTMLDivElement;
  private readonly selection = new TreeSelection();
  private readonly drag: TreeDragController;
  private readonly disposeDom: () => void;
  private pendingFrame = 0;
  private revealFrame = 0;
  private disposed = false;
  private rendered = new Map<string, { element: HTMLElement; signature: string }>();
  private countsMode: 'fsrs' | 'reading' | 'cards' | 'none' = 'fsrs';
  private counts: Record<string, FolderCounts & { total?: number }> = {};
  private maxRowWidth = 0;
  private types: TreeType[] = [];
  private order: TreeOrder = 'name';
  private generation = 0;
  private revealSequence = 0;
  private static readonly doubleClickDelay = 600;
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
    const mounted = mountTreeHostDom(host, {
      scheduleRender: () => this.scheduleRender(),
      clearSelection: () => this.clearSelection(),
      clickRow: (id, event) => {
        const node = this.nodes.get(id);
        if (node) this.rowClick(node, event);
      },
      contextEmpty: event => actions.context(null, event),
      dragMove: event => this.drag.dragMove(event),
      dragEnd: event => this.drag.dragEnd(event),
      dragCancel: pointerId => this.drag.dragCancel(pointerId),
    });
    this.spacer = mounted.spacer;
    this.layer = mounted.layer;
    this.disposeDom = mounted.dispose;
    const owner = this;
    this.drag = new TreeDragController({
      host: this.host,
      layer: this.layer,
      rowHeight: this.rowHeight,
      nodes: this.nodes,
      get flattened() {
        return owner.flattened;
      },
      actions: this.actions,
      options: this.options,
      selectedForMove: node => this.selectedForMove(node),
    });
  }
  cancelDrag(): void {
    this.drag.dragCancel();
  }
  destroy(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.generation++;
    this.revealSequence++;
    this.drag.dragCancel();
    this.disposeDom();
    if (this.pendingFrame) {
      cancelAnimationFrame(this.pendingFrame);
      this.pendingFrame = 0;
    }
    if (this.revealFrame) {
      cancelAnimationFrame(this.revealFrame);
      this.revealFrame = 0;
    }
    this.rendered.clear();
  }
  private scheduleRender(): void {
    if (this.disposed || this.pendingFrame) return;
    this.pendingFrame = requestAnimationFrame(() => {
      this.pendingFrame = 0;
      if (this.disposed) return;
      this.layout();
      this.render();
    });
  }
  private request<T = unknown>(action: ActionName, payload?: TreeRequestPayload): Promise<T> {
    return (this.options.request ?? window.reading.request)(action, payload) as Promise<T>;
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
    this.revealSequence++;
    if (this.selection.anchor !== id) this.selection.select(id);
    this.render();
  }
  clearSelection(): void {
    this.revealSequence++;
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
    this.revealSequence++;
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
  get byDueDate(): boolean {
    return this.order === 'due' || this.order === 'dueDesc';
  }

  setReviewDue(id: string, dueAt: number | null): void {
    const node = this.nodes.get(id);
    if (this.options.allowCardNesting !== false || !node || node.dueAt === dueAt) return;
    node.dueAt = dueAt;
    if (this.byDueDate) this.flatten();
  }

  setOrder(order: TreeOrder): void {
    if (this.order === order) return;
    this.order = order;
    this.flatten();
  }
  async setTypes(types: TreeType[]): Promise<void> {
    this.types = [...new Set(types.filter(type => ['topic', 'material', 'cloze'].includes(type)))];
    await this.reset();
  }
  async reset(): Promise<void> {
    if (this.disposed) return;
    this.drag.dragCancel();
    this.generation++;
    this.revealSequence++;
    const generation = this.generation;
    const open = [...this.expanded];
    this.cache.clear();
    this.nodes.clear();
    await this.load(null);
    if (this.disposed || generation !== this.generation) return;
    if (open.length) {
      const batchSize = 16;
      for (let i = 0; i < open.length; i += batchSize) {
        await Promise.all(open.slice(i, i + batchSize).map(id => this.load(id)));
        if (this.disposed || generation !== this.generation) return;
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
    if (this.disposed) return false;
    const generation = this.generation;
    const branches = await this.request<DirectoryBranch[]>('directoryBranches', {
      types: this.types,
      ...(maxNodes ? { maxNodes } : {}),
    });
    if (this.disposed || generation !== this.generation) return false;
    this.generation++;
    this.revealSequence++;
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
    this.revealSequence++;
    this.selection.select(node.id);
    this.render();
    this.actions.select(node);
  }

  private async load(parentId: string | null, more = false): Promise<void> {
    if (this.disposed) return;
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
        if (this.disposed || generation !== this.generation) return;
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
    if (this.disposed) return;
    if (this.expanded.delete(node.id)) {
      this.flatten();
      return;
    }
    const generation = this.generation;
    this.expanded.add(node.id);
    this.flatten();
    try {
      await this.load(node.id);
    } finally {
      if (!this.disposed && generation === this.generation) this.flatten();
    }
  }

  async refreshOpenBranches(): Promise<void> {
    await this.refresh([
      null,
      ...this.flattened.flatMap(row => (row.node && this.expanded.has(row.node.id) ? [row.node.id] : [])),
    ]);
  }

  async refresh(parentIds: Array<string | null>, expandId?: string): Promise<void> {
    if (this.disposed) return;
    const generation = this.generation;
    if (expandId) this.expanded.add(expandId);

    const requested = new Set(parentIds);
    const branches = new Set(requested);

    for (const id of branches) {
      const node = id ? this.nodes.get(id) : undefined;
      if (node && (requested.has(id) || (this.options.branchCreated && node.kind !== 'folder')))
        branches.add(node.parentId);
    }
    for (const parentId of branches) {
      if (this.disposed || generation !== this.generation) return;
      const cachedParent = typeof parentId === 'string' ? this.nodes.get(parentId) : undefined;
      if (parentId && cachedParent && !cachedParent.hasChildren) this.expanded.add(parentId);
      const branch = this.cache.get(this.key(parentId));
      if (!branch && parentId && !this.expanded.has(parentId)) continue;
      if (branch) branch.loaded = false;
      await this.load(parentId);
      if (this.disposed || generation !== this.generation) return;
    }
    this.flatten();
  }

  async reveal(id: string): Promise<void> {
    if (this.disposed) return;
    const generation = this.generation;
    const revealSeq = ++this.revealSequence;
    const path = await this.request<TreeNode[]>('directoryPath', { id, types: this.types });
    if (this.disposed || generation !== this.generation || revealSeq !== this.revealSequence) return;
    if (!path.length) {
      if (this.selection.anchor === id) this.clearSelection();
      return;
    }
    let parentId: string | null = null;
    for (const node of path) {
      await this.load(parentId);
      if (this.disposed || generation !== this.generation || revealSeq !== this.revealSequence) return;
      const branch = this.cache.get(this.key(parentId))!;
      mergeRevealedBranchNode(branch, node, this.options);
      this.nodes.set(node.id, node);
      if (node.id !== id) this.expanded.add(node.id);
      parentId = node.id;
    }
    if (this.selection.anchor !== id) this.selection.select(id);
    this.flatten();
    const at = this.flattened.findIndex(row => row.node?.id === id);
    if (at >= 0) {
      scrollTreeRowIntoView(this.host, this.flattened, this.rowHeight, at);
      this.render();
      if (this.revealFrame) cancelAnimationFrame(this.revealFrame);
      this.revealFrame = requestAnimationFrame(() => {
        this.revealFrame = 0;
        if (!this.disposed) this.render();
      });
    }
  }

  update(node: TreeNode): void {
    if (this.options.branchCreated && node.branchTime === undefined)
      node = { ...node, branchTime: this.nodes.get(node.id)?.branchTime };
    if (this.options.allowCardNesting !== undefined) {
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
    if (this.disposed) return;
    const pinned = this.options.pinnedRootId === undefined ? 'folder:unfiled' : this.options.pinnedRootId;
    const result = flattenBranches(
      id => this.cache.get(this.key(id)),
      this.expanded,
      pinned,
      this.options.preserveBranchOrder ? 'browser' : this.options.branchCreated ? 'branchCreated' : this.order,
    );
    this.flattened = result;
    updateTreeToggle(this.expandButton, (this.host.closest('details')?.open ?? true) && this.hasExpandedBranches());
    this.maxRowWidth = measureMaxRowWidth(result, this.options.rowStatus);
    const { physHeight } = this.scrollMetrics();
    this.spacer.style.height = physHeight + 'px';
    this.layout();
    this.render();
  }

  private scrollMetrics() {
    return computeTreeScrollMetrics(this.host, this.flattened.length, this.rowHeight);
  }

  private layout(): void {
    applyTreeLayout(this.host, this.spacer, this.layer, this.maxRowWidth);
  }

  private render(): void {
    if (this.disposed) return;
    renderTreeRows(this.renderHost());
  }
  private renderHost(): TreeRenderHost {
    const owner = this;
    return {
      host: this.host,
      layer: this.layer,
      rowHeight: this.rowHeight,
      get flattened() {
        return owner.flattened;
      },
      selection: this.selection,
      expanded: this.expanded,
      countsMode: this.countsMode,
      counts: this.counts,
      rendered: this.rendered,
      cache: this.cache,
      get maxRowWidth() {
        return owner.maxRowWidth;
      },
      set maxRowWidth(v) {
        owner.maxRowWidth = v;
      },
      actions: this.actions,
      options: this.options,
      scrollMetrics: () => this.scrollMetrics(),
      toggle: node => this.toggle(node),
      load: (parentId, more) => this.load(parentId, more),
      flatten: () => this.flatten(),
      bindDragSource: (row, node) => this.drag.bindDragSource(row, node),
    };
  }
}
