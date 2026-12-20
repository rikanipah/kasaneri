/** 渲染手动记忆树，处理选择、拖动、关系菜单和跳转。 */
import { t } from '../../core/i18n';
import {
  bindTreeFilters,
  mountTreeSort,
  type TreeOrder,
  renderTitleWithMath,
  sortTreeRows,
  TreeSelection,
  updateTreeFilters,
  updateTreeToggle,
  type TreeType,
} from '../../ui/trees';
import type { MemoryBranch, MemoryTreeRowItem, MemoryTreeSnapshot, RelationRole } from '../../core/model';
import {
  MemoryPanelDragController,
  memoryBranches as branches,
  memoryRoles as roles,
  type MemoryEntry as Entry,
  type MemoryGroupRole as GroupRole,
  type MemoryPanelActions as Actions,
} from './panel-drag';

export class CardRelationsPanel {
  private cardId: string | null = null;
  private readonly tree: HTMLUListElement;
  private readonly listViewport: HTMLElement;
  private readonly selection = new TreeSelection();
  private readonly expandButton: HTMLButtonElement;
  private readonly filters: HTMLElement;
  private types: TreeType[] = [];
  private order: TreeOrder = 'name';
  private readonly drag: MemoryPanelDragController;
  private snapshots: MemoryTreeSnapshot[] = [];
  private entries: Entry[] = [];
  private displayedRows: MemoryTreeRowItem[] = [];
  private readonly collapsed = new Set<string>();
  private signature = '';
  private showVersion = 0;

  constructor(
    private readonly host: HTMLDetailsElement,
    private readonly actions: Actions,
  ) {
    this.tree = host.querySelector('#memory-tree')!;
    this.listViewport = host.querySelector('.relation-panel')!;
    host.querySelector<HTMLElement>('.tree-heading-space')!.onclick = event => {
      event.preventDefault();
      this.clearSelection();
    };
    this.listViewport.addEventListener('click', event => {
      if (!(event.target as Element).closest('.tree-row')) this.clearSelection();
    });
    this.expandButton = host.querySelector('#memory-toggle-all')!;
    this.filters = host.querySelector('#memory-filters')!;
    this.expandButton.onclick = event => {
      event.preventDefault();
      const keys = this.expandableKeys();
      if (keys.every(key => !this.collapsed.has(key))) for (const key of keys) this.collapsed.add(key);
      else for (const key of keys) this.collapsed.delete(key);
      this.renderTree();
    };
    host.addEventListener('toggle', () => this.updateExpandButton());
    const allTypes: TreeType[] = ['topic', 'material', 'cloze'];
    try {
      const saved: unknown = JSON.parse(localStorage.getItem('ir.memoryTree.types') ?? 'null');
      this.types = Array.isArray(saved)
        ? saved.filter(type => ['topic', 'material', 'cloze'].includes(type))
        : allTypes;

      if (!localStorage.getItem('ir.memoryTree.emptyIsAll')) {
        if (Array.isArray(saved) && this.types.length === 0) this.types = [...allTypes];
        localStorage.setItem('ir.memoryTree.emptyIsAll', '1');
      }
    } catch {
      this.types = allTypes;
    }
    updateTreeFilters(this.filters, this.types);
    bindTreeFilters(this.filters, type => {
      if (type === 'all') this.types = this.types.length === 3 ? [] : [...allTypes];
      else this.types = this.types.includes(type) ? this.types.filter(value => value !== type) : [...this.types, type];
      updateTreeFilters(this.filters, this.types);
      try {
        localStorage.setItem('ir.memoryTree.types', JSON.stringify(this.types));
      } catch {}
      this.renderTree();
    });
    mountTreeSort(host, 'memory', order => {
      this.order = order;
      this.renderTree();
    });
    this.drag = new MemoryPanelDragController({
      tree: this.tree,
      listViewport: this.listViewport,
      selection: this.selection,
      collapsed: this.collapsed,
      getCardId: () => this.cardId,
      renderTree: () => this.renderTree(),
      relate: (ids, targetId, zone, branch, parentId, add) =>
        this.actions.relate(ids, targetId, zone, branch, parentId, add),
      error: message => this.actions.error(message),
    });
    window.addEventListener('pointermove', event => this.drag.dragMove(event));
    window.addEventListener('pointerup', event => this.drag.dragEnd(event));
    window.addEventListener('pointercancel', () => this.drag.dragCancel());

    this.tree.addEventListener('contextmenu', event => {
      if ((event.target as HTMLElement).closest('.tree-row')) return;
      event.preventDefault();
    });
  }

  focusedCardId(): string | null {
    return this.displayedRows.find(row => row.key === this.selection.anchor)?.id ?? this.cardId;
  }

  clearSelection(): void {
    this.selection.select(null);
    this.markSelection();
  }

  focusCard(id: string, revealPanel = true): void {
    if (revealPanel) this.host.open = true;
    else if (!this.host.open) return;
    let row =
      this.tree.querySelector<HTMLElement>(`.tree-row[data-card-id="${CSS.escape(id)}"][data-role="current"]`) ??
      this.tree.querySelector<HTMLElement>(`.tree-row[data-card-id="${CSS.escape(id)}"]`);
    if (!row && revealPanel) {
      const path = (entries: Entry[]): Entry[] | undefined => {
        for (const entry of entries) {
          if ('item' in entry && entry.item.id === id) return [entry];
          const child = path(entry.children);
          if (child) return [entry, ...child];
        }
      };
      const found = path(this.entries);
      if (found) {
        for (const entry of found) this.collapsed.delete(entry.key);
        this.renderTree();
        row = this.tree.querySelector<HTMLElement>(`.tree-row[data-card-id="${CSS.escape(id)}"]`);
      }
    }
    if (!row) return;
    row.click();
    row.scrollIntoView({ block: 'nearest' });
    this.listViewport.scrollLeft = 0;
  }

  async show(id: string | null): Promise<void> {
    const version = ++this.showVersion;
    if (!id) {
      this.cardId = null;
      this.host.hidden = true;
      return;
    }
    const snapshots = await Promise.all(
      branches.map(branch => window.reading.request<MemoryTreeSnapshot>('memoryTree', { id, branch })),
    );
    if (version !== this.showVersion) return;
    const changed = id !== this.cardId;
    const scrollTop = this.listViewport.scrollTop;
    if (changed) this.selection.select('current:' + id);
    const signature = JSON.stringify(snapshots.map(snapshot => snapshot.rows));
    this.cardId = id;
    this.host.hidden = false;
    if (signature === this.signature) {
      this.markSelection();
      return;
    }
    this.signature = signature;
    this.snapshots = snapshots;
    this.renderTree();
    this.listViewport.scrollTop = changed ? 0 : scrollTop;
    this.listViewport.scrollLeft = 0;
  }

  hasDirectParent(): boolean {
    return this.snapshots[branches.indexOf('memory')]?.rows.some(row => row.role === 'parent') ?? false;
  }

  private groupCards(rows: MemoryTreeRowItem[], branch: MemoryBranch): Entry[] {
    const labels = { parent: t('父卡'), sibling: t('同级'), child: t('子卡'), related: t('无方向关联') };
    const groups = new Map<GroupRole, Entry>();
    for (const group of roles) {
      if (group === 'sibling' && (branch === 'prerequisite' || (branch === 'memory' && !this.hasDirectParent())))
        continue;
      groups.set(group, { key: branch + ':' + group, label: labels[group], branch, group, children: [] });
    }
    const placed = new Map<string, { entry: Entry; group: GroupRole }>();
    for (const row of rows) {
      if (row.role === 'current') continue;
      const parent = row.parentId ? placed.get(row.parentId) : undefined;
      const group = row.role === 'branch' ? parent?.group : row.role;
      if (!group || (branch === 'prerequisite' && group === 'sibling')) continue;
      let heading = groups.get(group);
      if (!heading) {
        heading = { key: branch + ':' + group, label: labels[group], branch, group, children: [] };
        groups.set(group, heading);
      }
      const entry: Entry = { key: branch + ':' + row.key, item: row, branch, children: [] };
      (parent?.group === group ? parent.entry : heading).children.push(entry);
      placed.set(row.id, { entry, group });
    }
    const prepare = (entries: Entry[]): Entry[] => {
      const cards = entries.filter((entry): entry is Entry & { item: MemoryTreeRowItem } => 'item' in entry);
      for (const card of cards) card.children = prepare(card.children);
      const visible = cards.filter(card => this.types.includes(card.item.kind));
      const byItem = new Map(visible.map(card => [card.item, card]));
      const promoted = cards.filter(card => !byItem.has(card.item)).flatMap(card => card.children);
      for (const child of promoted) if ('item' in child) byItem.set(child.item, child);
      return sortTreeRows([...byItem.keys()], null, this.order).map(item => byItem.get(item)!);
    };
    for (const heading of groups.values()) heading.children = prepare(heading.children);
    return [...groups.values()];
  }

  private renderTree() {
    const current = this.snapshots[0]?.rows.find(row => row.role === 'current');
    const titles = { prerequisite: t('先修'), memory: t('直属'), related: t('关联') };
    this.entries = current
      ? [
          { key: current.key, item: current, branch: 'memory', children: [] },
          ...branches.map((branch, index) => ({
            key: 'branch:' + branch,
            label: titles[branch],
            branch,
            children: this.groupCards(this.snapshots[index].rows, branch),
          })),
        ]
      : [];
    const next = document.createDocumentFragment();
    const lastAt: boolean[] = [];
    const displayed: MemoryTreeRowItem[] = [];
    const append = (entries: Entry[], depth: number) => {
      for (const [index, entry] of entries.entries()) {
        const last = index === entries.length - 1;
        lastAt[depth] = last;
        const li = document.createElement('li');
        li.dataset.rowKey = entry.key;
        if ('label' in entry) {
          li.dataset.memoryBranch = entry.branch;
          if (entry.group) li.dataset.memoryGroup = entry.group;
        }
        const item = 'item' in entry ? { ...entry.item, key: entry.key, depth } : null;
        const row = this.buildRow(entry, item, last, lastAt, depth);
        li.append(row);
        next.append(li);
        if (item) displayed.push(item);
        if (this.expanded(entry)) append(entry.children, depth + 1);
      }
    };
    append(this.entries, 0);
    this.displayedRows = displayed;
    this.tree.replaceChildren(next);
    this.markSelection();
    this.updateExpandButton();
  }

  private expanded(entry: Entry): boolean {
    return this.expandable(entry) && !this.collapsed.has(entry.key);
  }

  private expandable(entry: Entry): boolean {
    return entry.children.length > 0 || ('label' in entry && entry.group !== undefined);
  }

  private expandableKeys(): string[] {
    const keys: string[] = [];
    const pending = [...this.entries];
    while (pending.length) {
      const entry = pending.pop()!;
      if (!this.expandable(entry)) continue;
      keys.push(entry.key);
      pending.push(...entry.children);
    }
    return keys;
  }

  private toggle(entry: Entry, label: boolean) {
    if (!this.expandable(entry)) return;
    if (!this.collapsed.delete(entry.key)) this.collapsed.add(entry.key);
    this.renderTree();
    this.tree
      .querySelector<HTMLElement>(
        `[data-row-key="${CSS.escape(entry.key)}"] > .tree-row > ${label ? '.tree-label' : '.tree-toggle'}`,
      )
      ?.focus({ preventScroll: true });
  }

  previewDirectoryDrop(drag: { ids: string[]; x: number; y: number } | null): void {
    this.drag.previewDirectoryDrop(drag);
  }
  previewTextSelectionDrop(point: { x: number; y: number } | null, onlyRelated = false): boolean {
    return this.drag.previewTextSelectionDrop(point, onlyRelated);
  }
  dropTextSelectionAt(
    x: number,
    y: number,
    onlyRelated = false,
  ): { targetId: string; branch: MemoryBranch; role: RelationRole } | null {
    return this.drag.dropTextSelectionAt(x, y, onlyRelated);
  }
  dropFromDirectory(ids: string[], x: number, y: number): boolean {
    return this.drag.dropFromDirectory(ids, x, y);
  }

  private updateExpandButton(): void {
    this.expandButton.disabled = !this.entries.length;
    updateTreeToggle(
      this.expandButton,
      this.expandableKeys().every(key => !this.collapsed.has(key)),
    );
  }

  private markSelection() {
    for (const row of this.tree.querySelectorAll<HTMLElement>('[data-selection-key]')) {
      row.classList.toggle('is-active', this.selection.includes(row.dataset.selectionKey!));
      const label = row.querySelector('.tree-label')!;
      if (row.dataset.cardId === this.cardId && row.dataset.role === 'current')
        label.setAttribute('aria-current', 'true');
      else label.removeAttribute('aria-current');
    }
  }

  private buildRow(
    entry: Entry,
    item: MemoryTreeRowItem | null,
    last: boolean,
    lastAt: boolean[],
    depth: number,
  ): HTMLElement {
    const row = document.createElement('div');
    row.className = 'tree-row';
    row.dataset.branch = entry.branch;
    if ('label' in entry) {
      row.classList.add('memory-group-row');
      if (entry.group) row.dataset.group = entry.group;
    }
    row.dataset.depth = String(depth);
    row.style.paddingLeft = depth * 20 + 3 + 'px';
    if (depth) {
      for (let ancestor = 1; ancestor < depth; ancestor++) {
        if (lastAt[ancestor]) continue;
        const rail = document.createElement('span');
        rail.className = 'tree-rail';
        rail.style.left = ancestor * 20 - 7 + 'px';
        row.append(rail);
      }
      const elbow = document.createElement('span');
      elbow.className = 'tree-elbow' + (last ? ' is-last' : '');
      elbow.style.left = depth * 20 - 7 + 'px';
      row.append(elbow);
    }
    const toggle = document.createElement('button');
    const expandable = this.expandable(entry);
    toggle.type = 'button';
    toggle.className = 'tree-toggle';
    toggle.disabled = !expandable;
    if (expandable) {
      const open = this.expanded(entry);
      toggle.textContent = open ? '−' : '+';
      toggle.setAttribute('aria-expanded', String(open));
      toggle.setAttribute('aria-label', open ? t('折叠') : t('展开'));
      toggle.onclick = event => {
        event.stopPropagation();
        this.toggle(entry, false);
      };
    }
    row.append(toggle);
    const label = document.createElement('button');
    label.type = 'button';
    label.className = 'tree-label';
    row.append(label);
    if ('label' in entry) {
      label.textContent = entry.label;
      label.disabled = !expandable;
      if (expandable) label.setAttribute('aria-expanded', String(this.expanded(entry)));
      label.onclick = () => this.toggle(entry, true);
      return row;
    }
    if (!item) return row;
    row.dataset.kind = item.kind;
    row.dataset.cardId = item.id;
    row.dataset.role = item.role;
    if (item.parentId) row.dataset.memoryParentId = item.parentId;
    row.dataset.selectionKey = item.key;
    label.title = item.title;
    const badge = document.createElement('span');
    badge.className = 'tree-type tree-type-' + item.kind;
    badge.textContent = item.kind === 'cloze' ? 'L' : 'T';
    badge.setAttribute('aria-hidden', 'true');
    const relatedLabel = item.arrow
      ? item.relatedRole === 'parent'
        ? t('关联父级')
        : item.relatedRole === 'child'
          ? t('关联子级')
          : item.relatedRole === 'sibling'
            ? t('关联同级')
            : t('无方向关联')
      : undefined;
    const relationship = item.prerequisiteRole
      ? item.prerequisiteRole === 'parent'
        ? t('先修父卡片')
        : t('先修子卡片')
      : (relatedLabel ??
        (item.role === 'parent'
          ? t('记忆父卡片')
          : item.role === 'sibling'
            ? t('记忆同级卡片')
            : item.role === 'child'
              ? t('记忆子卡片')
              : undefined));
    if (relationship) label.title = item.title + ' · ' + relationship;
    const text = document.createElement('span');
    text.className = 'tree-name';
    renderTitleWithMath(text, item.title);
    label.append(badge);
    if (item.prerequisiteMastered !== undefined) {
      const status = document.createElement('span');
      status.className = 'prerequisite-mastery';
      status.dataset.mastered = String(item.prerequisiteMastered);
      status.textContent = item.prerequisiteMastered ? '✓' : '×';
      status.title = t(item.prerequisiteMastered ? '已掌握' : '未解锁');
      status.setAttribute('aria-label', status.title);
      label.append(status);
    }
    label.append(text);
    this.bindCard(row, item);
    return row;
  }

  private bindCard(row: HTMLElement, item: MemoryTreeRowItem) {
    const { id } = item;
    row.onpointerdown = event => {
      this.drag.resetSuppressClick();
      if (event.button !== 0 || event.isPrimary === false) return;
      this.drag.startPointer(id, row.dataset.selectionKey!, event.clientX, event.clientY);
    };
    row.onclick = event => {
      if (this.drag.consumeSuppressClick()) return;
      const key = row.dataset.selectionKey!;
      if ((event.target as HTMLElement).closest('.tree-toggle')) return;
      if (event.shiftKey) {
        const visible = [...this.tree.querySelectorAll<HTMLElement>('[data-selection-key]')]
          .filter(item => !item.closest('ul[hidden]'))
          .map(item => item.dataset.selectionKey!);
        if (this.selection.extend(visible, key)) {
          this.markSelection();
          return;
        }
      }
      if (event.ctrlKey || event.metaKey) {
        this.selection.toggle(key);
        this.markSelection();
        return;
      }
      this.selection.select(key);
      this.markSelection();
    };
    row.ondblclick = event => {
      if (!event.shiftKey && !event.ctrlKey && !event.metaKey && !(event.target as HTMLElement).closest('.tree-toggle'))
        this.actions.open(id);
    };
    row.oncontextmenu = event => {
      event.preventDefault();
      const selected = this.selection.includes(item.key)
        ? this.displayedRows.filter(row => this.selection.includes(row.key))
        : [item];
      this.actions.context(item, selected, event);
    };
  }

  openPicker(
    id: string,
    kind: 'related' | 'memory',
    onPick: (targetId: string) => void,
    scope: 'all' | 'parent' | 'child' | 'sibling' = 'all',
  ) {
    void window.reading
      .pickCard({ sourceId: id, kind, scope: kind === 'memory' ? 'all' : scope })
      .then(target => {
        if (!target) return;
        onPick(target);
      })
      .catch(error => this.actions.error(String(error)));
  }
}
