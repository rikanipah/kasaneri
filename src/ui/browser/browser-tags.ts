/** 浏览侧栏层级标签树构建、搜索过滤与 AND/OR 多选渲染。 */
import { t } from '../../core/i18n';
import { tagLabel } from '../../core/tags';

export interface TagSummary {
  tag: string;
  count: number;
}

export interface BrowserTagTreeNode {
  full: string;
  label: string;
  depth: number;
  count: number;
  selectable: boolean;
}

export function buildBrowserTagTree(entries: ReadonlyArray<TagSummary>): BrowserTagTreeNode[] {
  const counts = new Map<string, number>();
  for (const entry of entries) {
    const clean = entry.tag.trim();
    if (!clean) continue;
    counts.set(clean, (counts.get(clean) ?? 0) + entry.count);
  }
  interface Draft {
    full: string;
    label: string;
    count: number;
    selectable: boolean;
    children: Map<string, Draft>;
  }
  const roots = new Map<string, Draft>();
  for (const [full, count] of counts) {
    const sep = full.includes('::') ? '::' : full.includes('/') ? '/' : '';
    const parts = sep ? full.split(sep).filter(Boolean) : [full];
    let level = roots;
    let prefix = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      prefix = i === 0 ? part : prefix + sep + part;
      let node = level.get(part);
      if (!node) {
        const display = i === 0 && parts.length === 1 ? tagLabel(prefix) : part;
        node = { full: prefix, label: display, count: 0, selectable: false, children: new Map() };
        level.set(part, node);
      }
      if (i === parts.length - 1) {
        node.count += count;
        node.selectable = true;
      }
      level = node.children;
    }
  }
  const out: BrowserTagTreeNode[] = [];
  const walk = (map: Map<string, Draft>, depth: number): number => {
    let subtotal = 0;
    const sorted = [...map.values()].sort((a, b) => a.label.localeCompare(b.label, 'zh-Hans-CN'));
    for (const node of sorted) {
      const index = out.length;
      out.push({
        full: node.full,
        label: node.label,
        depth,
        count: node.count,
        selectable: true,
      });
      const childTotal = walk(node.children, depth + 1);
      out[index].count = node.count || childTotal;
      subtotal += node.count + childTotal;
    }
    return subtotal;
  };
  walk(roots, 0);
  return out;
}

export interface BrowserTagsHost {
  readonly tags: Set<string>;
  tagMode: 'and' | 'or';
  tagFilterText: string;
  readonly allTags: ReadonlyArray<TagSummary>;
  onTagsChanged(): void;
}

export function renderBrowserTagSection(container: HTMLElement, host: BrowserTagsHost): void {
  container.replaceChildren();
  const controls = document.createElement('div');
  controls.className = 'browser-tag-controls';

  const input = document.createElement('input');
  input.type = 'search';
  input.className = 'browser-tag-search';
  input.value = host.tagFilterText;
  input.placeholder = t('筛选标签…');
  input.setAttribute('aria-label', t('筛选标签…'));

  const mode = document.createElement('button');
  mode.type = 'button';
  mode.className = 'browser-tag-mode';
  const syncMode = () => {
    mode.textContent = host.tagMode === 'or' ? t('任一满足') : t('全部满足');
    mode.title = host.tagMode === 'or' ? t('满足任一已选标签') : t('同时满足全部已选标签');
  };
  syncMode();
  mode.onclick = event => {
    event.preventDefault();
    event.stopPropagation();
    host.tagMode = host.tagMode === 'or' ? 'and' : 'or';
    syncMode();
    if (host.tags.size > 1) host.onTagsChanged();
  };

  controls.append(input, mode);
  const list = document.createElement('div');
  list.className = 'browser-tag-list';

  const renderList = () => {
    list.replaceChildren();
    const q = host.tagFilterText.trim().toLowerCase();
    const rows = buildBrowserTagTree(host.allTags).filter(
      item => !q || item.label.toLowerCase().includes(q) || item.full.toLowerCase().includes(q),
    );
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'browser-tag-empty';
      empty.textContent = host.allTags.length ? t('没有匹配的标签') : t('暂无标签');
      list.append(empty);
      return;
    }
    for (const item of rows) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.tabIndex = -1;
      btn.dataset.group = 'tag';
      btn.dataset.value = item.full;
      btn.style.paddingLeft = 9 + item.depth * 14 + 'px';
      const active = host.tags.has(item.full);
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', String(active));
      btn.title = item.full;
      const name = document.createElement('span');
      name.textContent = item.label;
      const count = document.createElement('span');
      count.className = 'browser-filter-count';
      count.textContent = item.count ? String(item.count) : '';
      btn.append(name, count);
      btn.onclick = event => {
        event.preventDefault();
        event.stopPropagation();
        if (host.tags.has(item.full)) host.tags.delete(item.full);
        else host.tags.add(item.full);
        btn.classList.toggle('is-active', host.tags.has(item.full));
        btn.setAttribute('aria-pressed', String(host.tags.has(item.full)));
        host.onTagsChanged();
      };
      list.append(btn);
    }
  };

  input.oninput = () => {
    host.tagFilterText = input.value;
    renderList();
  };
  renderList();
  container.append(controls, list);
}
