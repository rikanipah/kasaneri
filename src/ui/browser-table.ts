/** 复习浏览的平铺表格，保留旧列设置并只渲染可视行。 */
import { getLocale, t } from '../core/i18n';
import type { CatalogQuery, CatalogRow } from '../core/model';
import { TreeSelection } from './tree-controls';
import { mountHScroll } from './tree-hscroll';

const columns = [
  { key: 'title', label: '标题', sort: 'title', direction: 'asc', width: 260 },
  { key: 'kind', label: '类型', sort: 'kind', direction: 'desc', width: 70 },
  { key: 'folder', label: '文件夹', sort: 'folder', direction: 'asc', width: 130 },
  { key: 'state', label: '状态', sort: 'state', direction: 'desc', width: 92 },
  { key: 'due', label: '到期', sort: 'due', direction: 'asc', width: 150 },
  { key: 'reps', label: '次数', sort: 'reps', direction: 'desc', width: 60 },
  { key: 'createdAt', label: '添加日期', sort: 'created', direction: 'desc', width: 102 },
  { key: 'updatedAt', label: '修改日期', sort: 'updated', direction: 'desc', width: 102 },
] as const;
type Column = (typeof columns)[number];
type ColumnKey = Column['key'];
type Sort = NonNullable<CatalogQuery['sort']>;
type Direction = NonNullable<CatalogQuery['direction']>;
const byKey = new Map<string, Column>(columns.map(column => [column.key, column]));
const kinds = { folder: '文件夹', topic: '主题', material: '提取', cloze: '检测卡' };
const states = {
  new: '新卡',
  learning: '学习中',
  review: '复习',
  hold: '留存判定',
  buried: '已搁置',
  suspended: '待办暂停',
  empty: '未完成',
  push: '待办中',
  leech: '难记',
};
const rowHeight = 30;
const maxTableScrollPx = 16_000_000;

interface Actions {
  select(ids: string[], active: string | null): void;
  open(row: CatalogRow): void;
  context(row: CatalogRow, event: MouseEvent): void;
  sort(): void;
  hasConflict(id: string): boolean;
}

export class ReviewBrowserTable {
  sortKey: Sort = 'created';
  direction: Direction = 'desc';
  private items: CatalogRow[] = [];
  private positions = new Map<string, number>();
  private selection = new TreeSelection();
  private active: string | null = null;
  private order: Column[] = [...columns];
  private hidden = new Set<string>();
  private widths: Partial<Record<ColumnKey, number>> = {};
  private dragging: Column | null = null;
  private readonly scroll: HTMLElement;
  private readonly table: HTMLTableElement;
  private readonly head: HTMLTableRowElement;
  private readonly body: HTMLTableSectionElement;
  private readonly colgroup: HTMLElement;
  private readonly syncHorizontal: () => void;
  private readonly syncVertical: () => void;

  constructor(
    private readonly host: HTMLElement,
    private readonly actions: Actions,
  ) {
    host.innerHTML = `
      <div id="browser-table-hscroll" class="tree-hscroll" hidden aria-hidden="true"><div class="tree-hscroll-thumb"></div></div>
      <div class="browser-table-viewport">
        <div id="browser-table-scroll" tabindex="0"><table id="browser-table" aria-multiselectable="true" role="grid"><colgroup></colgroup><thead><tr></tr></thead><tbody id="browser-rows"></tbody></table></div>
        <div id="browser-scrollbar" hidden aria-hidden="true"><div id="browser-scrollbar-thumb"></div></div>
      </div>`;
    this.scroll = host.querySelector('#browser-table-scroll')!;
    this.syncHorizontal = mountHScroll(this.scroll, host.querySelector('#browser-table-hscroll')!).sync;
    this.syncVertical = this.bindVerticalScroll(host.querySelector('#browser-scrollbar')!);
    this.table = host.querySelector('table')!;
    this.table.setAttribute('aria-label', t('卡片列表'));
    this.head = this.table.querySelector('thead tr')!;
    this.body = this.table.tBodies[0];
    this.colgroup = this.table.querySelector('colgroup')!;
    let frame = 0;
    const schedule = () => {
      if (!frame)
        frame = requestAnimationFrame(() => {
          frame = 0;
          this.renderRows();
        });
    };
    this.scroll.addEventListener('scroll', schedule, { passive: true });
    new ResizeObserver(schedule).observe(this.scroll);
    this.body.onclick = event => {
      const row = this.eventRow(event);
      if (row) this.select(row.id, event);
      this.scroll.focus({ preventScroll: true });
    };
    this.body.ondblclick = event => {
      const row = this.eventRow(event);
      if (row && !event.shiftKey && !event.ctrlKey && !event.metaKey) this.actions.open(row);
    };
    this.body.oncontextmenu = event => {
      const row = this.eventRow(event);
      if (!row) return;
      event.preventDefault();
      if (!this.selection.includes(row.id)) this.select(row.id);
      this.actions.context(row, event);
    };
    this.scroll.onkeydown = event => {
      if (event.target !== this.scroll || !this.items.length) return;
      if (event.key === 'Enter') {
        const current = this.active && this.positions.get(this.active);
        if (typeof current === 'number') {
          event.preventDefault();
          this.actions.open(this.items[current]);
        }
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const current = this.active === null ? -1 : (this.positions.get(this.active) ?? -1);
        const index = Math.min(this.items.length - 1, Math.max(0, current + (event.key === 'ArrowDown' ? 1 : -1)));
        this.select(this.items[index].id, event);
        this.reveal(this.items[index].id);
      }
    };
    this.head.oncontextmenu = event => {
      event.preventDefault();
      this.showColumns(event);
    };
  }

  private bindVerticalScroll(track: HTMLElement): () => void {
    const thumb = track.firstElementChild as HTMLElement;
    const maxScroll = () => Math.max(0, this.scroll.scrollHeight - this.scroll.clientHeight);
    const travel = () => Math.max(1, track.clientHeight - thumb.offsetHeight);
    const sync = () => {
      const max = maxScroll();
      track.hidden = max <= 1;
      if (track.hidden) return;
      const height = track.clientHeight;
      const size = Math.min(
        Math.max(1, height - 12),
        Math.max(64, height * 0.12, (height * this.scroll.clientHeight) / this.scroll.scrollHeight),
      );
      thumb.style.height = Math.round(size) + 'px';
      thumb.style.transform = `translateY(${Math.round((this.scroll.scrollTop / max) * travel())}px)`;
    };
    let drag: { pointerId: number; y: number; top: number } | null = null;
    thumb.onpointerdown = event => {
      if (event.button !== 0) return;
      event.preventDefault();
      thumb.setPointerCapture(event.pointerId);
      drag = { pointerId: event.pointerId, y: event.clientY, top: this.scroll.scrollTop };
    };
    thumb.onpointermove = event => {
      if (drag?.pointerId !== event.pointerId) return;
      this.scroll.scrollTop = drag.top + ((event.clientY - drag.y) * maxScroll()) / travel();
    };
    thumb.onlostpointercapture = () => {
      drag = null;
    };
    track.onpointerdown = event => {
      if (event.button !== 0 || event.target === thumb) return;
      event.preventDefault();
      const y = event.clientY - track.getBoundingClientRect().top - thumb.offsetHeight / 2;
      this.scroll.scrollTop = (y * maxScroll()) / travel();
    };
    track.onwheel = event => {
      event.preventDefault();
      const unit = event.deltaMode === 1 ? rowHeight : event.deltaMode === 2 ? this.scroll.clientHeight : 1;
      this.scroll.scrollTop += event.deltaY * unit;
    };
    this.scroll.addEventListener('scroll', sync, { passive: true });
    return sync;
  }

  async loadSettings(): Promise<void> {
    const [saved, widths] = await Promise.all([
      window.reading.request<{ order?: string[]; hidden?: string[] } | null>('settingGet', { key: 'browserColumns' }),
      window.reading.request<typeof this.widths | null>('settingGet', { key: 'browserColumnWidths' }),
    ]);
    const savedOrder = Array.isArray(saved?.order) ? saved.order : [];
    this.order = [...new Set([...savedOrder, ...columns.map(column => column.key)])]
      .map(key => byKey.get(key))
      .filter((column): column is Column => !!column);
    this.hidden = new Set(Array.isArray(saved?.hidden) ? saved.hidden : []);
    if (!this.order.some(column => !this.hidden.has(column.key))) this.hidden.clear();
    this.widths = widths ?? {};
    this.renderHead();
  }

  setRows(items: CatalogRow[], id: string | null): void {
    this.items = items;
    this.positions = new Map(items.map((row, index) => [row.id, index]));
    this.active = id;
    this.selection.select(id);
    this.scroll.scrollTop = 0;
    if (id) this.reveal(id);
    this.renderRows();
  }

  focus(id: string): void {
    if (!this.positions.has(id)) return;
    this.select(id);
    this.reveal(id);
  }

  private select(id: string, event?: MouseEvent | KeyboardEvent): void {
    if (
      event?.shiftKey &&
      this.selection.extend(
        this.items.map(row => row.id),
        id,
      )
    )
      this.active = id;
    else if (event?.ctrlKey || event?.metaKey) {
      this.selection.toggle(id);
      this.active = this.selection.anchor;
    } else {
      this.selection.select(id);
      this.active = id;
    }
    this.markSelection();
    this.actions.select(
      this.items.filter(row => this.selection.includes(row.id)).map(row => row.id),
      this.active,
    );
  }

  private scrollScale(): number {
    const raw = this.items.length * rowHeight;
    if (raw <= maxTableScrollPx) return 1;
    const visible = Math.max(1, this.scroll.clientHeight - this.head.offsetHeight);
    const maxPhys = Math.max(1, maxTableScrollPx - visible);
    return Math.max(1, (raw - visible) / maxPhys);
  }

  private reveal(id: string): void {
    const index = this.positions.get(id);
    if (index === undefined) return;
    const scale = this.scrollScale();
    const offset = index * rowHeight,
      visible = this.scroll.clientHeight - this.head.offsetHeight;
    const virtualTop = this.scroll.scrollTop * scale;
    if (offset < virtualTop) this.scroll.scrollTop = offset / scale;
    else if (offset + rowHeight > virtualTop + visible) this.scroll.scrollTop = (offset + rowHeight - visible) / scale;
    this.renderRows();
  }

  private eventRow(event: Event): CatalogRow | undefined {
    const row = (event.target as Element).closest<HTMLTableRowElement>('tr[data-id]');
    const index = row && this.positions.get(row.dataset.id!);
    return typeof index === 'number' ? this.items[index] : undefined;
  }

  private visibleColumns() {
    return this.order.filter(column => !this.hidden.has(column.key));
  }

  private saveColumns() {
    void window.reading.request('settingSet', {
      key: 'browserColumns',
      value: { order: this.order.map(column => column.key), hidden: [...this.hidden] },
    });
  }

  private renderHead(): void {
    const visible = this.visibleColumns();
    this.colgroup.replaceChildren(
      ...visible.map(column => {
        const col = document.createElement('col');
        col.dataset.key = column.key;
        const width = this.widths[column.key];
        col.style.width =
          typeof width === 'number' && Number.isFinite(width) && width >= 42 ? width + 'px' : column.width + 'px';
        return col;
      }),
    );
    this.resizeTable();
    this.head.replaceChildren(
      ...visible.map(column => {
        const cell = document.createElement('th');
        cell.scope = 'col';
        cell.dataset.key = column.key;
        const current = this.sortKey === column.sort;
        cell.setAttribute('aria-sort', current ? (this.direction === 'asc' ? 'ascending' : 'descending') : 'none');
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'browser-th-sort';
        button.textContent = t(column.label);
        if (current) {
          const arrow = document.createElement('span');
          arrow.className = 'sort-arrow';
          arrow.setAttribute('aria-hidden', 'true');
          arrow.textContent = this.direction === 'asc' ? '▲' : '▼';
          button.append(arrow);
        }
        button.onclick = () => {
          this.direction = current ? (this.direction === 'asc' ? 'desc' : 'asc') : column.direction;
          this.sortKey = column.sort;
          this.renderHead();
          this.actions.sort();
        };
        const resize = document.createElement('span');
        resize.className = 'browser-th-resize';
        resize.onpointerdown = event => {
          if (event.button !== 0) return;
          event.preventDefault();
          event.stopPropagation();
          resize.setPointerCapture(event.pointerId);
          const from = event.clientX,
            width = cell.getBoundingClientRect().width;
          resize.onpointermove = move => {
            this.widths[column.key] = Math.max(42, Math.round(width + move.clientX - from));
            this.colgroup.querySelector<HTMLElement>(`[data-key="${column.key}"]`)!.style.width =
              this.widths[column.key] + 'px';
            this.resizeTable();
          };
          const finish = () => {
            resize.onpointermove = null;
            void window.reading.request('settingSet', { key: 'browserColumnWidths', value: this.widths });
          };
          resize.onpointerup = finish;
          resize.onpointercancel = finish;
        };
        cell.draggable = true;
        cell.ondragstart = event => {
          this.dragging = column;
          event.dataTransfer?.setData('text/plain', column.key);
        };
        cell.ondragend = () => {
          this.dragging = null;
        };
        cell.ondragover = event => {
          if (this.dragging && this.dragging !== column) event.preventDefault();
        };
        cell.ondrop = event => {
          const from = this.dragging;
          if (!from || from === column) return;
          event.preventDefault();
          const destination = this.order.indexOf(column);
          this.order.splice(this.order.indexOf(from), 1);
          this.order.splice(destination, 0, from);
          this.dragging = null;
          this.renderHead();
          this.renderRows();
          this.saveColumns();
        };
        cell.append(button, resize);
        return cell;
      }),
    );
  }

  private resizeTable(): void {
    this.table.style.minWidth =
      [...this.colgroup.children].reduce((sum, col) => sum + parseFloat((col as HTMLElement).style.width), 0) + 'px';
    this.syncHorizontal();
  }

  private showColumns(event: MouseEvent): void {
    this.host.querySelector('#browser-column-menu')?.remove();
    const menu = document.createElement('div');
    menu.id = 'browser-column-menu';
    menu.className = 'browser-column-menu';
    menu.popover = 'auto';
    menu.style.cssText = 'position:fixed;inset:auto;margin:0';
    const title = document.createElement('p');
    title.textContent = t('显示的列');
    menu.append(title);
    for (const column of columns) {
      const label = document.createElement('label');
      label.className = 'browser-column-row';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = !this.hidden.has(column.key);
      input.onchange = () => {
        if (input.checked) this.hidden.delete(column.key);
        else if (this.visibleColumns().length > 1) this.hidden.add(column.key);
        else {
          input.checked = true;
          return;
        }
        this.renderHead();
        this.renderRows();
        this.saveColumns();
      };
      label.append(input, t(column.label));
      menu.append(label);
    }
    const reset = document.createElement('button');
    reset.className = 'browser-column-reset';
    reset.type = 'button';
    reset.textContent = t('恢复默认列');
    reset.onclick = () => {
      this.order = [...columns];
      this.hidden.clear();
      this.renderHead();
      this.renderRows();
      this.saveColumns();
      menu.hidePopover();
    };
    menu.append(reset);
    this.host.append(menu);
    menu.showPopover();
    menu.style.left = Math.max(4, Math.min(event.clientX, innerWidth - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(4, Math.min(event.clientY, innerHeight - menu.offsetHeight - 4)) + 'px';
  }

  private cellValue(row: CatalogRow, key: ColumnKey): string {
    const editable = !row.deletedAt && row.kind !== 'folder';
    switch (key) {
      case 'title':
        return row.title;
      case 'kind':
        return t(kinds[row.kind]);
      case 'folder':
        return row.folderTitle || '—';
      case 'state':
        return t(states[row.state]);
      case 'due':
        return editable && row.dueAt
          ? new Date(row.dueAt).toLocaleString(getLocale(), { dateStyle: 'short', timeStyle: 'short' })
          : '—';
      case 'reps':
        return editable ? String(row.reps) : '—';
      case 'createdAt':
        return row.createdAt ? new Date(row.createdAt).toLocaleDateString(getLocale()) : '—';
      case 'updatedAt':
        return row.updatedAt ? new Date(row.updatedAt).toLocaleDateString(getLocale()) : '—';
    }
  }

  private markSelection(): void {
    for (const row of this.body.querySelectorAll<HTMLTableRowElement>('tr[data-id]')) {
      const selected = this.selection.includes(row.dataset.id!);
      row.classList.toggle('is-selected', selected);
      row.setAttribute('aria-selected', String(selected));
    }
  }

  private renderRows(): void {
    const fragment = document.createDocumentFragment(),
      visible = this.visibleColumns(),
      count = this.items.length;
    if (!count) {
      const row = document.createElement('tr'),
        cell = row.insertCell();
      cell.colSpan = visible.length;
      cell.className = 'browser-empty';
      cell.textContent = t('没有匹配的卡片');
      this.body.replaceChildren(row);
      this.syncVertical();
      return;
    }
    const scale = this.scrollScale();
    const virtualTop = this.scroll.scrollTop * scale;
    const start = Math.max(0, Math.floor(virtualTop / rowHeight) - 8);
    const end = Math.min(count, start + Math.ceil(this.scroll.clientHeight / rowHeight) + 17);
    const renderedPx = (end - start) * rowHeight;
    const totalPhys = Math.min(count * rowHeight, maxTableScrollPx);
    const topPx =
      scale === 1
        ? start * rowHeight
        : Math.max(0, Math.round(this.scroll.scrollTop - (virtualTop - start * rowHeight)));
    const bottomPx = scale === 1 ? (count - end) * rowHeight : Math.max(0, Math.round(totalPhys - topPx - renderedPx));
    const spacerPx = (px: number) => {
      if (px <= 0) return;
      const row = document.createElement('tr');
      row.className = 'browser-spacer';
      row.setAttribute('aria-hidden', 'true');
      const cell = row.insertCell();
      cell.colSpan = visible.length;
      cell.style.height = px + 'px';
      fragment.append(row);
    };
    spacerPx(topPx);
    for (let index = start; index < end; index++) {
      const row = this.items[index];
      const element = document.createElement('tr');
      element.dataset.id = row.id;
      element.classList.toggle('is-alternate', index % 2 === 1);
      for (const column of visible) {
        const cell = element.insertCell();
        cell.textContent = this.cellValue(row, column.key);
        if (column.key === 'title' && this.actions.hasConflict(row.id)) {
          const badge = document.createElement('span');
          badge.className = 'browser-conflict-badge';
          badge.textContent = t('冲突文件');
          cell.append(' ', badge);
        }
        if (column.key === 'kind') cell.className = 'browser-kind kind-' + row.kind;
        if (column.key === 'state') cell.className = 'browser-state state-' + row.state;
      }
      fragment.append(element);
    }
    spacerPx(bottomPx);
    this.body.replaceChildren(fragment);
    this.markSelection();
    this.syncVertical();
  }
}
