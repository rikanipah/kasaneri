/** 渲染浏览窗口的筛选、卡片列表和卡片信息。 */
import { t } from '../../core/i18n';
import type { FolderInfo, TreeNode } from '../../core/model';
import { StatisticsDialog } from '../statistics';
import { DirectoryTree, mountHScroll } from '../trees';
import {
  loadBrowserConflicts,
  openBrowserConflict,
  showBrowserInformation,
  type BrowserConflictsHost,
} from './browser-conflicts';
import { createContainerPath, type BrowserZone } from './browser-containers';
import { highlightBrowserFilters, renderBrowserFilters, type BrowserFiltersHost } from './browser-filters';
import { bindBrowserHost, createBrowserState, type BrowserCard, type BrowserState } from './browser-hosts';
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
  syncBrowserViewMode,
  type BrowserOpenHost,
} from './browser-reload';
import { mountBrowserSearchBar, type BrowserSearchBarController } from './browser-search-bar';
import { browserRowClass, browserStateLabel } from './browser-table-columns';

export class CardBrowser {
  private readonly state: BrowserState = createBrowserState();
  private readonly title: HTMLElement;
  private readonly cardTree: DirectoryTree;
  private readonly searchBar: BrowserSearchBarController;
  private readonly information: StatisticsDialog;

  get visible(): boolean {
    return this.state.visible;
  }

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
        if (this.state.activeId) void this.actions.contentChanged(this.state.activeId);
        void this.refresh();
      },
      this.element('browser-information'),
      id => this.actions.reviewMemory(id),
    );
    const s = this.state;
    this.cardTree = new DirectoryTree(
      this.element('browser-card-tree'),
      {
        select: () => this.selectionChanged(),
        context: (node, event) => {
          if (node)
            this.actions.context(
              { id: node.id, kind: node.kind, deletedAt: s.nodes.get(node.id)?.deletedAt ?? null },
              event,
            );
        },
        move: (nodes, ...args) => {
          if (!nodes.some(n => s.nodes.get(n.id)?.hold)) this.actions.moveTree(nodes, ...args);
        },
        moveAsParent: (nodes, target) => {
          if (!nodes.some(n => s.nodes.get(n.id)?.hold)) this.actions.moveAsParent(nodes, target);
        },
        rename: node => this.actions.openWindow(node.id),
        deselect: () => this.selectionChanged(),
      },
      this.element('browser-expand') as HTMLButtonElement,
      {
        request: async (action, payload) => {
          if (action === 'children') return { items: s.groups.get(payload?.parentId ?? null) ?? [], cursor: null };
          if (action === 'directoryBranches') return [...s.groups].map(([parentId, items]) => ({ parentId, items }));
          if (action === 'directoryPath') {
            const result: TreeNode[] = [],
              seen = new Set<string>();
            for (let id: string | null = payload?.id ?? null; id && s.nodes.has(id); id = s.parents.get(id) ?? null) {
              if (seen.has(id)) throw Error(t('目录包含循环关系。'));
              seen.add(id);
              const node = s.nodes.get(id);
              if (node && 'hasChildren' in node) result.unshift(node);
            }
            return result;
          }
          throw Error(t('无效请求。'));
        },
        open: node => {
          if (!s.nodes.get(node.id)?.deletedAt) this.actions.openWindow(node.id);
        },
        selectionChanged: () => this.selectionChanged(),
        parentFor: node => s.parents.get(node.id) ?? null,
        rowStatus: node => (s.pickOptions ? '' : browserStateLabel(s.nodes.get(node.id))),
        rowClass: node => (s.pickOptions ? '' : browserRowClass(s.nodes.get(node.id))),
        preserveBranchOrder: true,
      },
    );
    mountHScroll(this.cardTree.host, this.element('browser-hscroll'));
    this.element('browser-expand').onclick = () =>
      void this.actions.run(async () => {
        if (this.cardTree.hasExpandedBranches()) this.cardTree.collapseAll();
        else await this.cardTree.expandAll(getBrowserExpandLimit(s.zone, s.pickOptions));
      });
    const query = this.element('browser-query') as HTMLInputElement;
    this.searchBar = mountBrowserSearchBar({
      query,
      saveBtn: this.host.querySelector<HTMLButtonElement>('#browser-query-save'),
      clearBtn: this.host.querySelector<HTMLButtonElement>('#browser-query-clear'),
      historyBtn: this.host.querySelector<HTMLButtonElement>('#browser-query-history'),
      dropdown: this.host.querySelector<HTMLElement>('#browser-search-dropdown'),
      selectAllBtn: this.host.querySelector<HTMLButtonElement>('#browser-select-all'),
      onSearch: () => void this.actions.run(() => this.reload()),
      onSelectAll: () => this.selectAllVisible(),
    });
    query.onkeydown = event => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        this.searchBar.recordCurrent();
        this.searchBar.closeDropdown();
        void this.actions.run(() => this.reload());
      }
    };
    query.oninput = event => {
      if (!(event as InputEvent).isComposing && !query.value) void this.actions.run(() => this.reload());
    };
    bindBrowserFooter(
      Object.assign(Object.create(s), {
        element: (id: string) => this.element(id),
        selectedCards: () => this.selectedCards(),
        enabled: (node: BrowserCard) => this.enabled(node),
        refresh: () => void this.refresh(),
        reload: () => this.reload(),
        ...this.actions,
        runAction: (task: () => Promise<void>) => void this.actions.run(task),
      }),
    );
    bindBrowserResize(this.layoutHost());
  }

  currentZone(): BrowserZone {
    return this.state.zone;
  }

  private selectAllVisible(): void {
    if (this.state.zone === 'review' || this.state.zone === 'all') {
      this.state.reviewTable?.selectAll();
      return;
    }
    const ids = [...this.state.nodes.keys()];
    if (!ids.length) return;
    this.updateSelection(
      ids,
      this.state.activeId && this.state.nodes.has(this.state.activeId) ? this.state.activeId : ids[0],
    );
  }

  private element(id: string) {
    return this.host.querySelector<HTMLElement>('#' + id)!;
  }

  private layoutHost(): BrowserLayoutHost {
    return bindBrowserHost(this.state, this, {
      host: this.host,
      rule: this.rule,
      title: this.title,
      element: (id: string) => this.element(id),
      selectedCards: () => this.selectedCards(),
      enabled: (node: BrowserCard) => this.enabled(node),
      finishSelection: (confirm: boolean) => this.finishSelection(confirm),
      runAction: (task: () => Promise<void>) => void this.actions.run(task),
    });
  }

  private selectedCards(): BrowserCard[] {
    return [...this.state.selectedIds]
      .map(id => this.state.nodes.get(id))
      .filter((node): node is BrowserCard => !!node && !node.deletedAt);
  }

  private enabled(node: BrowserCard) {
    return node.kind === 'cloze' ? node.reviewEnabled : node.pushEnabled;
  }

  private selectionChanged() {
    this.updateSelection(this.cardTree.selectionIds(), this.cardTree.selectedNode()?.id ?? null);
  }

  private updateSelection(ids: string[], active: string | null): void {
    const previous = this.state.activeId;
    this.state.selectedIds = new Set(ids);
    this.state.activeId = active;
    this.highlight();
    if (this.state.activeId !== previous) void this.showInformation();
  }

  private conflictsHost(): BrowserConflictsHost {
    return bindBrowserHost(this.state, this, {
      beforeQuery: () => this.actions.beforeQuery(),
      contentChanged: (id: string) => this.actions.contentChanged(id),
      reloadEdit: (id: string) => this.reloadEdit(id),
      refresh: () => this.refresh(),
    });
  }

  private filtersHost(): BrowserFiltersHost {
    return bindBrowserHost(this.state, this, {
      filters: this.filters,
      isPicker: Boolean(this.state.pickOptions),
      switchZone: (next: BrowserZone) => void this.actions.run(() => this.switchZone(next)),
      createContainer: (rawPath: string, folders: FolderInfo[]) =>
        this.actions.run(() => this.createAndSelectContainer(rawPath, folders)),
      runReload: () => void this.actions.run(() => this.reload()),
    });
  }

  private async switchZone(next: BrowserZone): Promise<void> {
    if (!this.state.visible || this.state.pickOptions || this.state.zone === next) return;
    const seq = ++this.state.sequence;
    this.state.zone = next;
    this.state.folderId = null;
    this.state.folderHistory.clear();
    if (!(await syncBrowserViewMode(this.reloadHost(), seq))) return;
    await this.refreshFolders();
    if (!this.state.visible || seq !== this.state.sequence) return;
    await this.reload(true);
  }

  private async createAndSelectContainer(rawPath: string, folders: FolderInfo[]): Promise<void> {
    const id = await createContainerPath(this.state.zone, rawPath, folders);
    if (!id) return;
    if (id !== this.state.folderId) {
      this.state.folderHistory.push(this.state.folderId);
      this.state.folderId = id;
    }
    await this.refreshFolders();
    await this.reload();
  }

  private reloadHost(): BrowserOpenHost {
    return bindBrowserHost(this.state, this, {
      cardTree: this.cardTree,
      host: this.host,
      rule: this.rule,
      filters: this.filters,
      element: (id: string) => this.element(id),
      highlightFilters: () => this.highlightFilters(),
      highlight: () => this.highlight(),
      showInformation: () => this.showInformation(),
      beforeQuery: () => this.actions.beforeQuery(),
      beforeOpen: () => this.actions.beforeOpen(),
      setVisibility: (v: boolean) => this.actions.visibility(v),
      updateSelection: (ids: string[], active: string | null) => this.updateSelection(ids, active),
      openWindow: (id: string) => this.actions.openWindow(id),
      context: (row: { id: string; kind: TreeNode['kind']; deletedAt: string | null }, event: MouseEvent) =>
        this.actions.context(row, event),
      hasConflict: (id: string) => this.hasConflict(id),
      applyRatio: () => applyBrowserRatio(this.layoutHost()),
      refreshFolders: () => this.refreshFolders(),
      loadConflicts: () => this.loadConflicts(),
      openConflict: (id: string) => this.openConflict(id),
      runReload: () => void this.actions.run(() => this.reload()),
    });
  }

  private async showInformation() {
    return showBrowserInformation(
      bindBrowserHost(this.state, this, {
        information: this.information,
        element: (id: string) => this.element(id),
        onOpenConflict: (id: string) => this.openConflict(id),
      }),
    );
  }

  private highlight() {
    highlightBrowserSelection(this.layoutHost());
  }

  private async finishSelection(confirm: boolean) {
    return finishBrowserSelection(
      {
        pickOptions: this.state.pickOptions,
        selectedIds: this.state.selectedIds,
        hide: () => this.hide(),
        closed: () => this.actions.closed(),
      },
      confirm,
    );
  }

  private async reload(expandOnOpen = false, createdId?: string) {
    return reloadBrowser(this.reloadHost(), expandOnOpen, createdId);
  }

  open(status?: 'conflict', initialId?: string | null, zone: BrowserZone = 'main') {
    return this.actions.run(async () => {
      this.state.folderHistory.clear();
      void this.searchBar.load();
      await openBrowser(this.reloadHost(), status, initialId, zone);
      this.searchBar.syncControls();
    });
  }

  close() {
    return this.actions.run(async () => {
      await this.actions.beforeQuery();
      this.hide();
      await this.actions.closed();
    });
  }

  hide() {
    this.state.visible = false;
    this.state.sequence++;
    this.searchBar.closeDropdown();
    this.cardTree.cancelDrag();
    this.information.clear();
    this.host.hidden = true;
    this.rule.hidden = true;
    this.filters.hidden = true;
    this.actions.visibility(false);
  }

  toggle() {
    return this.state.visible ? this.close() : this.open();
  }

  private async refreshFolders() {
    return refreshBrowserFolders(this.reloadHost(), folders => renderBrowserFilters(this.filtersHost(), folders));
  }

  refresh() {
    return this.actions.run(async () => {
      if (!this.state.visible) return;
      await this.refreshFolders();
      await this.loadConflicts().catch(() => {});
      await this.reload();
    });
  }

  showCreated(id: string) {
    return this.reload(false, id);
  }

  async reloadEdit(id: string) {
    if (this.state.visible && this.state.activeId === id) await this.showInformation();
  }

  filterFolder(id: string) {
    if (id !== this.state.folderId) this.state.folderHistory.push(this.state.folderId);
    this.state.folderId = id;
    this.highlightFilters();
    void this.refresh();
  }

  markActive(id: string, _folderId?: string | null) {
    if (!this.state.visible || !this.state.nodes.has(id)) return;
    if (this.state.zone === 'review' || this.state.zone === 'all') this.state.reviewTable?.focus(id);
    else void this.cardTree.reveal(id).then(() => this.selectionChanged());
  }

  reviewMemoryCardId(): string | null {
    return this.state.visible && this.state.activeId && !this.state.nodes.get(this.state.activeId)?.deletedAt
      ? this.state.activeId
      : null;
  }

  hasConflict(id: string): boolean {
    return Boolean(this.state.conflicts.get(id)?.length);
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
    return this.state.conflicts
      .get(id)
      ?.find(item => item.kind === 'content')
      ?.versions.map(v => v.id);
  }
}
