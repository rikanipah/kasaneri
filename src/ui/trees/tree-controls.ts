/** 提供待办树和记忆树共享的筛选、排序及选择控件。 */
import { t } from '../../core/i18n';
import type { NodeKind, TreeNode } from '../../core/model';
import { renderFormula } from '../editor';
import { setIcon } from '../primitives';

export type InlineTitleSegment = { type: 'text'; value: string } | { type: 'math'; formula: string };

const INLINE_TITLE_MATH = /\\\(([^\n]+?)\\\)|(?<!\\)\$(?!\$)((?:\\[^\n]|[^\\\n$])+?)\$/g;

/** 拆出标题中的行内公式（`$...$` / `\(...\)`）；不含公式标记时零正则直出。 */
export function parseInlineTitleMath(text: string): InlineTitleSegment[] | null {
  if (!text.includes('$') && !text.includes('\\(')) return null;
  INLINE_TITLE_MATH.lastIndex = 0;
  let match: RegExpExecArray | null;
  let cursor = 0;
  let parts: InlineTitleSegment[] | null = null;
  while ((match = INLINE_TITLE_MATH.exec(text)) !== null) {
    const formula = (match[1] ?? match[2] ?? '').trim();
    if (!formula) continue;
    parts ??= [];
    if (match.index > cursor) parts.push({ type: 'text', value: text.slice(cursor, match.index) });
    parts.push({ type: 'math', formula });
    cursor = match.index + match[0].length;
  }
  if (!parts) return null;
  if (cursor < text.length) parts.push({ type: 'text', value: text.slice(cursor) });
  return parts;
}

/** 轻量渲染树节点或面包屑标题：纯文本直接走 textContent，含行内公式时复用 KaTeX 缓存。 */
export function renderTitleWithMath(element: HTMLElement, text: string): void {
  const parts = parseInlineTitleMath(text);
  if (!parts) {
    element.textContent = text;
    return;
  }
  const fragment = document.createDocumentFragment();
  for (const part of parts) {
    if (part.type === 'text') {
      fragment.append(document.createTextNode(part.value));
    } else {
      const span = document.createElement('span');
      span.className = 'title-math';
      span.innerHTML = renderFormula(part.formula, false);
      fragment.append(span);
    }
  }
  element.replaceChildren(fragment);
}

export type TreeType = 'topic' | 'material' | 'cloze';
export type TreeFilterType = TreeType | 'all';
const naturalName = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const typeOrder: Record<NodeKind, number> = { folder: 0, topic: 1, material: 2, cloze: 3 };

export function sortTreeRows<
  T extends { id?: string; title: string; kind: NodeKind; branchTime?: number; hasChildren?: boolean },
>(rows: readonly T[], pinnedId?: string | null, order: 'name' | 'recent' | 'browser' = 'name'): T[] {
  return [...rows].sort((a, b) => {
    if (pinnedId) {
      const pinned = Number(b.id === pinnedId) - Number(a.id === pinnedId);
      if (pinned) return pinned;
    }
    const folders = Number(b.kind === 'folder') - Number(a.kind === 'folder');
    if (folders) return folders;
    if (order === 'browser') {
      const branches = Number(!!b.hasChildren) - Number(!!a.hasChildren);
      if (branches) return branches;
      const typeDiff = typeOrder[a.kind] - typeOrder[b.kind];
      if (typeDiff) return typeDiff;
    }
    if (order === 'recent' && a.kind !== 'folder') {
      const diff = (b.branchTime ?? 0) - (a.branchTime ?? 0);
      if (diff) return diff;
    }
    return naturalName.compare(a.title, b.title);
  });
}

export class TreeSelection {
  anchor: string | null = null;
  private selected = new Set<string>();

  select(id: string | null): void {
    this.anchor = id;
    this.selected = id === null ? new Set() : new Set([id]);
  }

  selectMany(ids: string[]): void {
    this.anchor = ids[0] ?? null;
    this.selected = new Set(ids);
  }

  toggle(id: string): void {
    if (this.selected.delete(id)) {
      if (this.anchor === id) this.anchor = [...this.selected].at(-1) ?? null;
    } else {
      this.selected.add(id);
      this.anchor = id;
    }
  }

  includes(id: string): boolean {
    return this.selected.has(id);
  }

  extend(ids: string[], id: string): boolean {
    if (this.anchor === null) return false;
    const start = ids.indexOf(this.anchor),
      end = ids.indexOf(id);
    if (start < 0 || end < 0) return false;
    this.selected = new Set(ids.slice(Math.min(start, end), Math.max(start, end) + 1));
    return true;
  }
}

export function updateTreeToggle(button: HTMLButtonElement, expanded: boolean): void {
  const label = t(expanded ? '收起全部' : '展开全部');
  if (button.title === label && button.firstChild) return;
  button.title = label;
  button.setAttribute('aria-label', label);
  setIcon(button, expanded ? 'chevrons-in' : 'chevrons-out');
}

export function updateTreeFilters(host: HTMLElement, types: readonly TreeType[]): void {
  for (const button of host.querySelectorAll<HTMLButtonElement>('button[data-type]')) {
    const type = button.dataset.type as TreeFilterType;
    button.setAttribute('aria-pressed', String(type === 'all' ? types.length === 3 : types.includes(type)));
  }
}

export function bindTreeFilters(host: HTMLElement, pick: (type: TreeFilterType) => void): void {
  for (const button of host.querySelectorAll<HTMLButtonElement>('button[data-type]')) {
    button.onclick = event => {
      event.preventDefault();
      pick(button.dataset.type as TreeFilterType);
    };
  }
}

export function bindTreeSearch(
  popover: HTMLElement,
  search: (query: string) => Promise<TreeNode[]>,
  pick: (id: string) => void,
  error: (message: string) => void,
): void {
  const input = popover.querySelector<HTMLInputElement>('.tree-search-input')!;
  const results = popover.querySelector<HTMLElement>('.tree-search-results')!;
  let timer: ReturnType<typeof setTimeout> | undefined,
    version = 0,
    entries: TreeNode[] = [],
    active = -1;
  const close = () => {
    if (popover.matches(':popover-open')) popover.hidePopover();
  };
  const mark = () => {
    [...results.children].forEach((child, index) => child.classList.toggle('is-active', index === active));
    results.children[active]?.scrollIntoView({ block: 'nearest' });
  };
  const show = (nodes: TreeNode[] | null) => {
    entries = nodes ?? [];
    active = nodes?.length ? 0 : -1;
    results.replaceChildren();
    if (nodes && !nodes.length) {
      const empty = document.createElement('p');
      empty.className = 'tree-search-empty';
      empty.textContent = t('没有匹配的卡片');
      results.append(empty);
      return;
    }
    for (const node of entries) {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('role', 'option');
      button.dataset.id = node.id;
      button.title = node.title;
      const badge = document.createElement('span');
      badge.className = 'tree-type tree-type-' + node.kind;
      badge.textContent = node.kind === 'cloze' ? 'L' : 'T';
      badge.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span');
      text.className = 'tree-name';
      text.textContent = node.title;
      button.append(badge, text);
      button.onclick = () => {
        const id = node.id;
        close();
        pick(id);
      };
      results.append(button);
    }
    mark();
  };
  const run = async (query: string, current: number) => {
    try {
      const nodes = await search(query);
      if (current === version && popover.matches(':popover-open')) show(nodes);
    } catch (cause) {
      if (current === version && popover.matches(':popover-open'))
        error(cause instanceof Error ? cause.message : String(cause));
    }
  };
  input.oninput = () => {
    clearTimeout(timer);
    const query = input.value.trim(),
      current = ++version;
    show(null);
    if (query) timer = setTimeout(() => void run(query, current), 150);
  };
  input.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!entries.length) return;
      event.preventDefault();
      active = (active + (event.key === 'ArrowDown' ? 1 : entries.length - 1)) % entries.length;
      mark();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      close();
    } else if (event.key === 'Enter') {
      const node = entries[active] ?? entries[0];
      if (!node) return;
      event.preventDefault();
      close();
      pick(node.id);
    }
  };
  popover.addEventListener('toggle', event => {
    if ((event as Event & { newState?: string }).newState !== 'open') return;
    clearTimeout(timer);
    version++;
    input.value = '';
    show(null);
    input.focus();
  });
}
