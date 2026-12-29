/** 浏览窗口左侧区域切换、容器树（撤回/新建）、卡片类型、状态与层级标签筛选器。 */
import { t } from '../../core/i18n';
import type { CatalogQuery, CatalogStatus, FolderInfo, NodeKind } from '../../core/model';
import { icon } from '../primitives';
import type { BrowserZone, ContainerHistory } from './browser-containers';
import { renderBrowserTagSection, type TagSummary } from './browser-tags';

export interface BrowserFiltersHost {
  readonly filters: HTMLElement;
  readonly zone: BrowserZone;
  readonly isPicker?: boolean;
  folderId: string | null;
  readonly kinds: Set<NonNullable<CatalogQuery['kinds']>[number]>;
  readonly statuses: Set<CatalogStatus>;
  readonly tags: Set<string>;
  tagMode: 'and' | 'or';
  tagFilterText: string;
  readonly allTags: ReadonlyArray<TagSummary>;
  readonly expandedDecks: Set<string>;
  readonly groupOpen: Record<string, boolean>;
  readonly folderHistory: ContainerHistory;
  readonly folderCounts: Record<
    string,
    { new?: number; learning?: number; review?: number; readingDue?: number; total?: number }
  >;
  switchZone(zone: BrowserZone): void;
  createContainer(rawPath: string, folders: FolderInfo[]): Promise<void>;
  runReload(): void;
}

function toggleSet<T>(set: Set<T>, value: T): void {
  if (set.has(value)) set.delete(value);
  else set.add(value);
}

export function renderBrowserFilters(host: BrowserFiltersHost, folders: FolderInfo[]): void {
  host.filters.replaceChildren();
  const persist = () =>
    void window.reading.request('settingSet', {
      key: 'browserFilterLayout',
      value: { groups: host.groupOpen, decks: [...host.expandedDecks] },
    });

  if (!host.isPicker) {
    const zoneBar = document.createElement('div');
    zoneBar.className = 'browser-zone-tabs';
    zoneBar.setAttribute('role', 'tablist');
    zoneBar.setAttribute('aria-label', t('切换浏览区域'));
    for (const [z, label] of [
      ['all', t('全部')],
      ['review', t('复习')],
      ['main', t('待办')],
      ['system', t('体系')],
    ] as const) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'browser-zone-tab' + (host.zone === z ? ' is-active' : '');
      btn.setAttribute('role', 'tab');
      btn.setAttribute('aria-selected', String(host.zone === z));
      btn.textContent = label;
      btn.onclick = () => {
        if (host.zone !== z) host.switchZone(z);
      };
      zoneBar.append(btn);
    }
    host.filters.append(zoneBar);
  }

  const section = (text: string, key: string, actions?: HTMLElement[]) => {
    const details = document.createElement('details');
    details.className = 'browser-filter-section';
    details.dataset.section = key;
    details.open = !!host.groupOpen[key];
    const heading = document.createElement('summary');
    heading.tabIndex = -1;
    const title = document.createElement('span');
    title.textContent = text;
    heading.append(title);
    if (actions?.length) {
      const box = document.createElement('span');
      box.className = 'browser-section-actions';
      box.append(...actions);
      heading.append(box);
    }
    const content = document.createElement('div');
    details.append(heading, content);
    host.filters.append(details);
    details.ontoggle = event => {
      if (event.target !== details) return;
      host.groupOpen[key] = details.open;
      persist();
    };
    return content;
  };

  const choice = (targetHost: HTMLElement, label: string, group: 'folder' | 'kind' | 'status', value: string) => {
    const button = document.createElement('button');
    button.tabIndex = -1;
    button.dataset.group = group;
    button.dataset.value = value;
    if (group === 'folder') button.innerHTML = icon('folder');
    if (group === 'kind' && value) {
      const dot = document.createElement('i');
      dot.className = 'kind-dot kind-' + value;
      dot.setAttribute('aria-hidden', 'true');
      button.append(dot);
    }
    if (group === 'status' && value) {
      const dot = document.createElement('i');
      dot.className = 'state-dot state-' + value;
      dot.setAttribute('aria-hidden', 'true');
      button.append(dot);
    }
    const text = document.createElement('span');
    text.textContent = label;
    button.append(text);
    button.title = label;
    button.onclick = event => {
      event.preventDefault();
      event.stopPropagation();
      if (group === 'folder') {
        const next = value || null;
        if (next !== host.folderId) {
          host.folderHistory.push(host.folderId);
          host.folderId = next;
          undoBtn.disabled = !host.folderHistory.canUndo;
        }
      } else if (group === 'kind') toggleSet(host.kinds, value as NodeKind);
      else toggleSet(host.statuses, value as CatalogStatus);
      highlightBrowserFilters(host);
      host.runReload();
    };
    if (group === 'folder' && value) {
      const counts = host.folderCounts[value];
      const due =
        host.zone === 'review'
          ? (counts?.new || 0) + (counts?.learning || 0) + (counts?.review || 0)
          : host.zone === 'system'
            ? counts?.total || 0
            : counts?.readingDue || 0;
      const badge = document.createElement('span');
      badge.className = 'browser-filter-count';
      badge.textContent = due ? String(due) : '';
      button.append(badge);
    }
    targetHost.append(button);
    return button;
  };

  const undoBtn = document.createElement('button');
  undoBtn.type = 'button';
  undoBtn.className = 'browser-mini-act';
  undoBtn.innerHTML = icon('undo-2');
  undoBtn.title = t('撤回上一次容器选择');
  undoBtn.disabled = !host.folderHistory.canUndo;
  undoBtn.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    const prev = host.folderHistory.pop();
    if (!prev.ok) return;
    host.folderId = prev.value;
    undoBtn.disabled = !host.folderHistory.canUndo;
    highlightBrowserFilters(host);
    host.runReload();
  };

  const addBox = document.createElement('div');
  addBox.className = 'browser-container-add';
  addBox.hidden = true;
  const addInput = document.createElement('input');
  addInput.type = 'text';
  addInput.placeholder = host.zone === 'review' ? t('新建牌组（支持 / 或 ::）') : t('新建文件夹（支持 / 或 ::）');
  const submitAdd = async () => {
    const raw = addInput.value.trim();
    if (!raw) return;
    addInput.disabled = true;
    try {
      await host.createContainer(raw, folders);
      addInput.value = '';
      addBox.hidden = true;
    } finally {
      addInput.disabled = false;
    }
  };
  addInput.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      void submitAdd();
    } else if (event.key === 'Escape') {
      addBox.hidden = true;
    }
  };
  addBox.append(addInput);

  const addBtn = document.createElement('button');
  addBtn.type = 'button';
  addBtn.className = 'browser-mini-act';
  addBtn.innerHTML = icon('plus');
  addBtn.title = host.zone === 'review' ? t('新建牌组（支持 / 或 ::）') : t('新建文件夹（支持 / 或 ::）');
  addBtn.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    const details = addBtn.closest('details');
    if (details) details.open = true;
    addBox.hidden = !addBox.hidden;
    if (!addBox.hidden) addInput.focus();
  };

  const deckLabel = host.zone === 'review' ? t('牌组') : host.zone === 'system' ? t('体系文件夹') : t('文件夹');
  const allLabel =
    host.zone === 'review' ? t('全部牌组') : host.zone === 'system' ? t('全部体系文件夹') : t('全部文件夹');
  const deckHost = section(deckLabel, 'folder', host.isPicker ? [undoBtn] : [undoBtn, addBtn]);
  deckHost.append(addBox);
  choice(deckHost, allLabel, 'folder', '');
  const children = new Map<string | null, FolderInfo[]>();
  for (const folder of folders) {
    const list = children.get(folder.parentId) || [];
    list.push(folder);
    children.set(folder.parentId, list);
  }
  const stack = (children.get(null) || [])
    .slice()
    .reverse()
    .map(node => ({ node, targetHost: deckHost }));
  while (stack.length) {
    const { node, targetHost } = stack.pop()!,
      sub = children.get(node.id) || [];
    if (sub.length) {
      const details = document.createElement('details');
      details.className = 'browser-deck';
      details.dataset.deck = node.id;
      details.open = host.expandedDecks.has(node.id);
      const summary = document.createElement('summary'),
        content = document.createElement('div');
      content.className = 'browser-deck-children';
      choice(summary, node.title, 'folder', node.id);
      details.append(summary, content);
      targetHost.append(details);
      details.ontoggle = event => {
        if (event.target !== details) return;
        if (details.open) host.expandedDecks.add(node.id);
        else host.expandedDecks.delete(node.id);
        persist();
      };
      for (const child of sub.slice().reverse()) stack.push({ node: child, targetHost: content });
    } else choice(targetHost, node.title, 'folder', node.id);
  }

  if (host.zone === 'main' || host.zone === 'all') {
    const kindHost = section(t('卡片类型'), 'kind');
    for (const [value, label] of [
      ['topic', t('主题')],
      ['material', t('提取')],
      ['cloze', t('检测卡')],
    ])
      choice(kindHost, label, 'kind', value);
  }

  const statusHost = section(t('学习状态'), 'status');
  for (const [value, label] of [
    ['new', t('新卡')],
    ['learning', t('学习中')],
    ['due', t('已到期')],
    ['review', t('复习')],
    ['blocked', t('先修父卡锁定')],
    ['hold', t('留存判断')],
    ['buried', t('已搁置')],
    ['suspended', t('待办暂停')],
    ['push', t('待办中')],
    ['unscheduled', t('未排程')],
    ['completed', t('已完成')],
    ['leech', t('leech')],
    ['conflict', t('冲突文件')],
  ])
    choice(statusHost, label, 'status', value);

  const tagHost = section(t('标签'), 'tag');
  renderBrowserTagSection(tagHost, {
    tags: host.tags,
    get tagMode() {
      return host.tagMode;
    },
    set tagMode(v) {
      host.tagMode = v;
    },
    get tagFilterText() {
      return host.tagFilterText;
    },
    set tagFilterText(v) {
      host.tagFilterText = v;
    },
    allTags: host.allTags,
    onTagsChanged: () => host.runReload(),
  });
  highlightBrowserFilters(host);
}

export function highlightBrowserFilters(host: BrowserFiltersHost): void {
  for (const button of host.filters.querySelectorAll<HTMLButtonElement>('button[data-group]')) {
    const group = button.dataset.group,
      value = button.dataset.value ?? '';
    const active =
      group === 'folder'
        ? host.folderId === null
          ? value === ''
          : host.folderId === value
        : group === 'kind'
          ? host.kinds.has(value as NodeKind)
          : group === 'tag'
            ? host.tags.has(value)
            : host.statuses.has(value as CatalogStatus);
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', String(active));
    button.classList.remove('is-current');
  }
}
