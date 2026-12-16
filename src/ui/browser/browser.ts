/** 渲染浏览窗口的筛选、卡片列表和卡片信息。 */
import { t } from '../../core/i18n';
import type {
  CatalogQuery,
  CatalogRow,
  CatalogStatus,
  CardPickOptions,
  CatalogTreeNode,
  TreeNode,
  SyncConflictItem,
} from '../../core/model';
import { browserStateLabel } from './browser-table-columns';
import { DirectoryTree, mountHScroll } from '../trees';
import { StatisticsDialog } from '../statistics';
import {
  loadBrowserConflicts,
  openBrowserConflict,
  showBrowserInformation,
  type BrowserConflictsHost,
} from './browser-conflicts';
import { highlightBrowserFilters, renderBrowserFilters, type BrowserFiltersHost } from './browser-filters';
import {
  applyBrowserRatio,
  bindBrowserFooter,
  bindBrowserResize,
  finishBrowserSelection,
  highlightBrowserSelection,
  mountBrowserShell,
  type BrowserActions,
  type BrowserLayoutHost,
} from './browser-layout';
import {
  getBrowserExpandLimit,
  openBrowser,
  refreshBrowserFolders,
  reloadBrowser,
  type BrowserOpenHost,
} from './browser-reload';
type BrowserCard = CatalogTreeNode | CatalogRow;
export class CardBrowser {
  visible = false;
  private zone: 'main' | 'review' | 'system' = 'main';
  private pickOptions: CardPickOptions | null = null;
  private activeId: string | null = null;
  private selectedIds = new Set<string>();
  private infoId: string | null = null;
  private total = 0;
  private sequence = 0;
  private ratio = 42;
  private folderId: string | null = null;
  private kinds = new Set<NonNullable<CatalogQuery['kinds']>[number]>();
  private statuses = new Set<CatalogStatus>();
  private expandedDecks = new Set<string>();
  private groupOpen: Record<string, boolean> = { folder: true, kind: false, status: false };
  private conflicts = new Map<string, SyncConflictItem[]>();
  private folderCounts: BrowserOpenHost['folderCounts'] = {};
  private groups = new Map<string | null, CatalogTreeNode[]>();
  private nodes = new Map<string, BrowserCard>();
  private parents = new Map<string, string | null>();
  private readonly title: HTMLElement;
  private readonly cardTree: DirectoryTree;
  private reviewTable: BrowserOpenHost['reviewTable'] | null = null;
  private readonly information: StatisticsDialog;
  constructor(
    private host: HTMLElement,
    private rule: HTMLElement,
    private filters: HTMLElement,
    private actions: BrowserActions,
  ) {
    mountBrowserShell(host);
    this.title = document.createElement('div');
    this.title.id = 'browser-title';
    if (new URLSearchParams(location.search).get('browser') === '1')
      document.getElementById('topbar')?.prepend(this.title);
    this.information = new StatisticsDialog(
      window.reading.request,
      () => {
        if (this.activeId) void this.actions.contentChanged(this.activeId);
        void this.refresh();
      },
      this.element('browser-information'),
      id => this.actions.reviewMemory(id),
    );
    this.cardTree = new DirectoryTree(
      this.element('browser-card-tree'),
      {
        select: () => this.selectionChanged(),
        context: (node, event) => {
          if (node)
            this.actions.context(
              { id: node.id, kind: node.kind, deletedAt: this.nodes.get(node.id)?.deletedAt ?? null },
              event,
            );
        },
        move: (nodes, ...args) => {
          if (!nodes.some(n => this.nodes.get(n.id)?.hold)) this.actions.moveTree(nodes, ...args);
        },
        moveAsParent: (nodes, target) => {
          if (!nodes.some(n => this.nodes.get(n.id)?.hold)) this.actions.moveAsParent(nodes, target);
        },
        rename: node => this.actions.openWindow(node.id),
        deselect: () => this.selectionChanged(),
      },
      this.element('browser-expand') as HTMLButtonElement,
      {
        request: async (action, payload) => {
          if (action === 'children') return { items: this.groups.get(payload?.parentId ?? null) ?? [], cursor: null };
          if (action === 'directoryBranches') return [...this.groups].map(([parentId, items]) => ({ parentId, items }));
          if (action === 'directoryPath') {
            const result: TreeNode[] = [],
              seen = new Set<string>();
            for (
              let id: string | null = payload?.id ?? null;
              id && this.nodes.has(id);
              id = this.parents.get(id) ?? null
            ) {
              if (seen.has(id)) throw Error(t('目录包含循环关系。'));
              seen.add(id);
              const node = this.nodes.get(id);
              if (node && 'hasChildren' in node) result.unshift(node);
            }
            return result;
          }
          throw Error(t('无效请求。'));
        },
        open: node => {
          if (!this.nodes.get(node.id)?.deletedAt) this.actions.openWindow(node.id);
        },
        selectionChanged: () => this.selectionChanged(),
        parentFor: node => this.parents.get(node.id) ?? null,
        rowStatus: node => (this.pickOptions ? '' : browserStateLabel(this.nodes.get(node.id))),
        preserveBranchOrder: true,
      },
    );
    mountHScroll(this.cardTree.host, this.element('browser-hscroll'));
    this.element('browser-expand').onclick = () =>
      void this.actions.run(async () => {
        if (this.cardTree.hasExpandedBranches()) this.cardTree.collapseAll();
        else await this.cardTree.expandAll(getBrowserExpandLimit(this.zone, this.pickOptions));
      });
    const query = this.element('browser-query') as HTMLInputElement;
    query.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        void this.actions.run(() => this.reload());
      }
    };
    query.oninput = event => {
      if (!(event as InputEvent).isComposing && !query.value) void this.actions.run(() => this.reload());
    };
    const owner = this;
    bindBrowserFooter({
      get pickOptions() {
        return owner.pickOptions;
      },
      get zone() {
        return owner.zone;
      },
      get folderId() {
        return owner.folderId;
      },
      get selectedIds() {
        return owner.selectedIds;
      },
      get nodes() {
        return owner.nodes;
      },
      hasExportCards: Boolean(this.actions.exportCards),
      element: id => this.element(id),
      selectedCards: () => this.selectedCards(),
      enabled: node => this.enabled(node),
      refresh: () => void this.refresh(),
      reload: () => this.reload(),
      ...this.actions,
      exportCards: (ids, anchor) => this.actions.exportCards!(ids, anchor),
      runAction: task => void this.actions.run(task),
    });
    bindBrowserResize(this.layoutHost());
  }
  private element(id: string) {
    return this.host.querySelector<HTMLElement>('#' + id)!;
  }
  private applyRatio() {
    applyBrowserRatio(this.layoutHost());
  }
  private layoutHost(): BrowserLayoutHost {
    const owner = this;
    return {
      host: this.host,
      rule: this.rule,
      title: this.title,
      get ratio() {
        return owner.ratio;
      },
      set ratio(v) {
        owner.ratio = v;
      },
      zone: this.zone,
      pickOptions: this.pickOptions,
      total: this.total,
      selectedIds: this.selectedIds,
      nodes: this.nodes,
      hasExportCards: Boolean(this.actions.exportCards),
      element: id => this.element(id),
      selectedCards: () => this.selectedCards(),
      enabled: node => this.enabled(node),
      finishSelection: confirm => this.finishSelection(confirm),
      runAction: task => void this.actions.run(task),
    };
  }
  private selectedCards() {
    return [...this.selectedIds]
      .map(id => this.nodes.get(id))
      .filter((node): node is BrowserCard => !!node && !node.deletedAt);
  }
  private enabled(node: BrowserCard) {
    return node.kind === 'cloze' ? node.reviewEnabled : node.pushEnabled;
  }
  private selectionChanged() {
    this.updateSelection(this.cardTree.selectionIds(), this.cardTree.selectedNode()?.id ?? null);
  }
  private updateSelection(ids: string[], active: string | null): void {
    const previous = this.activeId;
    this.selectedIds = new Set(ids);
    this.activeId = active;
    this.highlight();
    if (this.activeId !== previous) void this.showInformation();
  }
  private conflictsHost(): BrowserConflictsHost {
    const owner = this;
    return {
      get conflicts() {
        return owner.conflicts;
      },
      set conflicts(v) {
        owner.conflicts = v;
      },
      nodes: this.nodes,
      beforeQuery: () => this.actions.beforeQuery(),
      contentChanged: id => this.actions.contentChanged(id),
      reloadEdit: id => this.reloadEdit(id),
      refresh: () => this.refresh(),
    };
  }
  private filtersHost(): BrowserFiltersHost {
    const owner = this;
    return {
      filters: this.filters,
      zone: this.zone,
      get folderId() {
        return owner.folderId;
      },
      set folderId(v) {
        owner.folderId = v;
      },
      kinds: this.kinds,
      statuses: this.statuses,
      expandedDecks: this.expandedDecks,
      groupOpen: this.groupOpen,
      folderCounts: this.folderCounts,
      runReload: () => void this.actions.run(() => this.reload()),
    };
  }
  private reloadHost(): BrowserOpenHost {
    const owner = this;
    return {
      get visible() {
        return owner.visible;
      },
      set visible(v) {
        owner.visible = v;
      },
      get zone() {
        return owner.zone;
      },
      set zone(v) {
        owner.zone = v;
      },
      get pickOptions() {
        return owner.pickOptions;
      },
      set pickOptions(v) {
        owner.pickOptions = v;
      },
      get sequence() {
        return owner.sequence;
      },
      set sequence(v) {
        owner.sequence = v;
      },
      get reviewTable() {
        return owner.reviewTable;
      },
      set reviewTable(v) {
        owner.reviewTable = v;
      },
      get activeId() {
        return owner.activeId;
      },
      set activeId(v) {
        owner.activeId = v;
      },
      get selectedIds() {
        return owner.selectedIds;
      },
      set selectedIds(v) {
        owner.selectedIds = v;
      },
      get folderId() {
        return owner.folderId;
      },
      set folderId(v) {
        owner.folderId = v;
      },
      kinds: this.kinds,
      get statuses() {
        return owner.statuses;
      },
      set statuses(v) {
        owner.statuses = v;
      },
      get groups() {
        return owner.groups;
      },
      set groups(v) {
        owner.groups = v;
      },
      get nodes() {
        return owner.nodes;
      },
      set nodes(v) {
        owner.nodes = v;
      },
      parents: this.parents,
      get total() {
        return owner.total;
      },
      set total(v) {
        owner.total = v;
      },
      get groupOpen() {
        return owner.groupOpen;
      },
      set groupOpen(v) {
        owner.groupOpen = v;
      },
      get expandedDecks() {
        return owner.expandedDecks;
      },
      set expandedDecks(v) {
        owner.expandedDecks = v;
      },
      get ratio() {
        return owner.ratio;
      },
      set ratio(v) {
        owner.ratio = v;
      },
      get conflicts() {
        return owner.conflicts;
      },
      get folderCounts() {
        return owner.folderCounts;
      },
      set folderCounts(v) {
        owner.folderCounts = v;
      },
      cardTree: this.cardTree,
      host: this.host,
      rule: this.rule,
      filters: this.filters,
      element: id => this.element(id),
      highlightFilters: () => this.highlightFilters(),
      highlight: () => this.highlight(),
      showInformation: () => this.showInformation(),
      beforeQuery: () => this.actions.beforeQuery(),
      beforeOpen: () => this.actions.beforeOpen(),
      setVisibility: v => this.actions.visibility(v),
      updateSelection: (ids, active) => this.updateSelection(ids, active),
      openWindow: id => this.actions.openWindow(id),
      context: (row, event) => this.actions.context(row, event),
      hasConflict: id => this.hasConflict(id),
      applyRatio: () => this.applyRatio(),
      refreshFolders: () => this.refreshFolders(),
      loadConflicts: () => this.loadConflicts(),
      openConflict: id => this.openConflict(id),
      runReload: () => void this.actions.run(() => this.reload()),
    };
  }
  private async showInformation() {
    const owner = this;
    return showBrowserInformation({
      conflicts: this.conflicts,
      nodes: this.nodes,
      activeId: this.activeId,
      get infoId() {
        return owner.infoId;
      },
      set infoId(v) {
        owner.infoId = v;
      },
      information: this.information,
      element: id => this.element(id),
      onOpenConflict: id => this.openConflict(id),
    });
  }
  private highlight() {
    highlightBrowserSelection(this.layoutHost());
  }
  private async finishSelection(confirm: boolean) {
    return finishBrowserSelection(
      {
        pickOptions: this.pickOptions,
        selectedIds: this.selectedIds,
        hide: () => this.hide(),
        closed: () => this.actions.closed(),
      },
      confirm,
    );
  }
  private async reload(expandOnOpen = false, createdId?: string) {
    return reloadBrowser(this.reloadHost(), expandOnOpen, createdId);
  }
  open(status?: 'conflict', initialId?: string | null, zone: 'main' | 'review' | 'system' = 'main') {
    return this.actions.run(() => openBrowser(this.reloadHost(), status, initialId, zone));
  }
  close() {
    return this.actions.run(async () => {
      await this.actions.beforeQuery();
      this.hide();
      await this.actions.closed();
    });
  }
  hide() {
    this.visible = false;
    this.sequence++;
    this.information.clear();
    this.host.hidden = true;
    this.rule.hidden = true;
    this.filters.hidden = true;
    this.actions.visibility(false);
  }
  toggle() {
    return this.visible ? this.close() : this.open();
  }
  private async refreshFolders() {
    return refreshBrowserFolders(this.reloadHost(), folders => renderBrowserFilters(this.filtersHost(), folders));
  }
  refresh() {
    return this.actions.run(async () => {
      if (!this.visible) return;
      await this.refreshFolders();
      await this.loadConflicts().catch(() => {});
      await this.reload();
    });
  }
  showCreated(id: string) {
    return this.reload(false, id);
  }
  async flushEdit(): Promise<void> {}
  hasUnsavedEdit(_id: string, _content: string, _answer: string): boolean {
    return false;
  }
  async reloadEdit(id: string) {
    if (this.visible && this.activeId === id) await this.showInformation();
  }
  filterFolder(id: string) {
    this.folderId = id;
    this.highlightFilters();
    void this.refresh();
  }
  markActive(id: string, _folderId?: string | null) {
    if (!this.visible || !this.nodes.has(id)) return;
    if (this.zone === 'review') this.reviewTable?.focus(id);
    else void this.cardTree.reveal(id).then(() => this.selectionChanged());
  }
  reviewMemoryCardId(): string | null {
    return this.visible && this.activeId && !this.nodes.get(this.activeId)?.deletedAt ? this.activeId : null;
  }
  hasConflict(id: string): boolean {
    return Boolean(this.conflicts.get(id)?.length);
  }
  private highlightFilters() {
    highlightBrowserFilters(this.filtersHost());
  }
  private async loadConflicts() {
    return loadBrowserConflicts(this.conflictsHost());
  }
  async openConflict(id: string): Promise<void> {
    return openBrowserConflict(this.conflictsHost(), id);
  }
  conflictHeads(id: string): string[] | undefined {
    return this.conflicts
      .get(id)
      ?.find(item => item.kind === 'content')
      ?.versions.map(v => v.id);
  }
}
