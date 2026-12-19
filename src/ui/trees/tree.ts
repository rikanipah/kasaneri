/** 呈现待办树，处理分支展开、选中、拖动及菜单。 */
import type { ActionName, ChildrenPage, DirectoryBranch, TreeNode, FolderCounts } from '../../core/model';
import { sortTreeRows, TreeSelection, updateTreeToggle, type TreeType } from './tree-controls';
import { TreeDragController } from './tree-drag';
import {
  renderTreeRows,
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
  private pendingFrame = 0;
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
    document.addEventListener('pointermove', event => this.drag.dragMove(event));
    document.addEventListener('pointerup', event => this.drag.dragEnd(event));
    document.addEventListener('pointercancel', () => this.drag.dragCancel());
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

  async refreshSavedBranch(id: string) {
    if (!this.options.recentCards) return;
    const node = this.nodes.get(id);
    if (node) await this.refresh([node.parentId]);
    else await this.refreshOpenBranches();
  }

  async refreshOpenBranches(): Promise<void> {
    await this.refresh([
      null,
      ...this.flattened.flatMap(row => (row.node && this.expanded.has(row.node.id) ? [row.node.id] : [])),
    ]);
  }

  async refresh(parentIds: Array<string | null>, expandId?: string): Promise<void> {
    if (expandId) this.expanded.add(expandId);

    const requested = new Set(parentIds);
    const branches = new Set(requested);

    for (const id of branches) {
      const node = id ? this.nodes.get(id) : undefined;
      if (node && (requested.has(id) || (this.options.recentCards && node.kind !== 'folder')))
        branches.add(node.parentId);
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
      else {
        if (this.options.recentCards) node.branchTime = branch.items[position].branchTime;
        branch.items[position] = node;
      }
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
    if (this.options.recentCards && node.branchTime === undefined)
      node = { ...node, branchTime: this.nodes.get(node.id)?.branchTime };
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
      sortTreeRows(
        this.cache.get(this.key(id))?.items ?? [],
        id === null ? pinned : null,
        this.options.preserveBranchOrder ? 'browser' : this.options.recentCards ? 'recent' : 'name',
      );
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
      if (this.options.rowStatus)
        for (const ch of this.options.rowStatus(row.node)) textWidth += ch.charCodeAt(0) > 0x7f ? 13 : 7;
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
