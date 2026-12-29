/** 浏览窗口的目录树与复习表格异步数据加载与状态同步。 */
import type {
  CardPickOptions,
  CatalogPage,
  CatalogQuery,
  CatalogRow,
  CatalogStatus,
  CatalogTreeBranch,
  CatalogTreeNode,
  FolderInfo,
  SyncConflictItem,
} from '../../core/model';
import type { DirectoryTree } from '../trees';
import type { BrowserZone } from './browser-containers';
import { ReviewBrowserTable } from './browser-table';
import type { TagSummary } from './browser-tags';

const browserExpandLimit = 1000;
const reviewPageSize = 10000;

export interface BrowserReloadHost {
  readonly visible: boolean;
  readonly zone: BrowserZone;
  readonly pickOptions: CardPickOptions | null;
  sequence: number;
  readonly reviewTable: ReviewBrowserTable | null;
  activeId: string | null;
  selectedIds: Set<string>;
  folderId: string | null;
  readonly kinds: Set<NonNullable<CatalogQuery['kinds']>[number]>;
  statuses: Set<CatalogStatus>;
  readonly tags?: Set<string>;
  readonly tagMode?: 'and' | 'or';
  allTags?: TagSummary[];
  groups: Map<string | null, CatalogTreeNode[]>;
  nodes: Map<string, CatalogTreeNode | CatalogRow>;
  parents: Map<string, string | null>;
  total: number;
  readonly cardTree: DirectoryTree;
  readonly conflicts: Map<string, SyncConflictItem[]>;
  folderCounts: Record<
    string,
    { new?: number; learning?: number; review?: number; readingDue?: number; total?: number }
  >;
  element(id: string): HTMLElement;
  highlightFilters(): void;
  highlight(): void;
  showInformation(): Promise<void>;
  beforeQuery(): Promise<void>;
}

export function buildBrowserQueryInput(host: BrowserReloadHost): CatalogQuery {
  const kinds =
    host.zone === 'review' ? ['cloze' as const] : host.zone === 'system' ? ['material' as const] : [...host.kinds];
  const tags = host.tags?.size ? [...host.tags] : undefined;
  return {
    query: (host.element('browser-query') as HTMLInputElement).value,
    folderId: host.folderId,
    kinds,
    statuses: [...host.statuses],
    ...(tags ? { tags, tagMode: host.tagMode ?? 'and' } : {}),
    ...(host.pickOptions ? { pick: host.pickOptions } : {}),
    ...(host.statuses.has('conflict') ? { conflictIds: [...host.conflicts.keys()] } : {}),
  };
}

export async function refreshBrowserFolders(
  host: BrowserOpenHost,
  renderFilters: (folders: FolderInfo[]) => void,
): Promise<void> {
  const zone = host.zone;
  const [folders, counts, tagList] = await Promise.all([
    zone === 'main' || zone === 'all'
      ? window.reading.request<FolderInfo[]>('folders')
      : window.reading.request<FolderInfo[]>('zoneContainers', { zone }),
    zone === 'review'
      ? window.reading.request<typeof host.folderCounts>('reviewDeckCounts')
      : zone === 'system'
        ? window.reading
            .request<Record<string, number>>('systemFolderCounts')
            .then(map => Object.fromEntries(Object.entries(map).map(([id, total]) => [id, { total }])))
        : window.reading.request<typeof host.folderCounts>('folderCounts'),
    window.reading.request<TagSummary[]>('allTags').catch(() => [] as TagSummary[]),
  ]);
  if (!host.visible) return;
  host.folderCounts = counts;
  host.allTags = tagList;
  if (host.folderId && !folders.some(folder => folder.id === host.folderId)) host.folderId = null;
  const scroll = host.filters.scrollTop;
  renderFilters(folders);
  host.filters.scrollTop = scroll;
}

export function getBrowserExpandLimit(zone: BrowserZone, pickOptions: CardPickOptions | null): number {
  return zone === 'main' && !pickOptions ? Infinity : browserExpandLimit;
}

function expandLimit(host: BrowserReloadHost): number {
  return getBrowserExpandLimit(host.zone, host.pickOptions);
}

export async function reloadBrowser(host: BrowserReloadHost, expandOnOpen = false, createdId?: string): Promise<void> {
  if (!host.visible) return;
  await host.beforeQuery();
  const sequence = ++host.sequence;
  if ((host.zone === 'review' || host.zone === 'all') && host.reviewTable) {
    await reloadReviewTable(host, host.reviewTable, sequence, createdId);
    return;
  }
  let branches = await window.reading.request<CatalogTreeBranch[]>('catalogTree', buildBrowserQueryInput(host));
  if (sequence !== host.sequence || !host.visible) return;
  if (createdId && !host.pickOptions && !branches.some(branch => branch.items.some(card => card.id === createdId))) {
    branches = await window.reading.request<CatalogTreeBranch[]>('catalogTree', { query: '' });
    if (sequence !== host.sequence || !host.visible) return;
    (host.element('browser-query') as HTMLInputElement).value = '';
    host.folderId = null;
    host.kinds.clear();
    host.statuses.clear();
    host.highlightFilters();
  }
  const previous = host.activeId;
  host.groups = new Map(branches.map(branch => [branch.parentId, branch.items]));
  host.nodes.clear();
  host.parents.clear();
  for (const branch of branches)
    for (const node of branch.items) {
      host.nodes.set(node.id, node);
      host.parents.set(node.id, branch.parentId);
    }
  host.total = host.nodes.size;
  if (previous && !host.nodes.has(previous)) host.cardTree.clearSelection();
  const limit = expandLimit(host);
  if (expandOnOpen && host.total <= limit) await host.cardTree.expandAll(limit);
  else await host.cardTree.reset();
  if (sequence !== host.sequence || !host.visible) return;
  const target =
    createdId && host.nodes.has(createdId)
      ? createdId
      : previous && host.nodes.has(previous)
        ? previous
        : host.groups.get(null)?.[0]?.id;
  if (target) {
    await host.cardTree.reveal(target);
    if (sequence !== host.sequence || !host.visible) return;
    host.cardTree.selectNode(target);
  } else host.cardTree.clearSelection();
  host.selectedIds = new Set(host.cardTree.selectionIds());
  host.activeId = target ?? null;
  host.highlight();
  await host.showInformation();
}

async function reloadReviewTable(
  host: BrowserReloadHost,
  table: ReviewBrowserTable,
  sequence: number,
  createdId?: string,
): Promise<void> {
  const query = buildBrowserQueryInput(host);
  const seekId = createdId ?? host.activeId ?? null;
  type LoadedBatch = {
    input: CatalogQuery;
    items: CatalogRow[];
    exactTotal?: number;
    cursor: CatalogQuery['cursor'];
    hasMore: boolean;
  };
  const load = async (input: CatalogQuery, eagerTarget: string | null): Promise<LoadedBatch | null> => {
    const sort = table.sortKey,
      direction = table.direction;
    const items: CatalogRow[] = [];
    let exactTotal: number | undefined;
    let cursor: CatalogQuery['cursor'] = null;
    let hasMore = false;
    for (;;) {
      const page: CatalogPage = await window.reading.request<CatalogPage>('catalog', {
        ...input,
        sort,
        direction,
        offset: items.length,
        limit: reviewPageSize,
        countTotal: items.length === 0,
        ...(cursor ? { cursor } : {}),
      });
      if (sequence !== host.sequence || !host.visible) return null;
      // 封顶值只表示至少有这些结果；首批之后不再计数，满页时按需续页或定位目标行。
      if (!items.length && !page.totalCapped && page.total >= 0) exactTotal = page.total;
      items.push(...page.items);
      cursor = page.nextCursor ?? null;
      hasMore = !(page.items.length < page.limit || (exactTotal !== undefined && items.length >= exactTotal));
      if (!hasMore) break;
      if (!eagerTarget) break;
      if (items.some(row => row.id === eagerTarget) && (exactTotal !== undefined || items.at(-1)?.id !== eagerTarget)) {
        break;
      }
    }
    return { input, items, exactTotal, cursor, hasMore };
  };
  let batch = await load(query, seekId);
  if (!batch) return;
  if (createdId && !batch.items.some(row => row.id === createdId)) {
    batch = await load({ query: '', ...(host.zone === 'review' ? { kinds: ['cloze'] } : {}) }, createdId);
    if (!batch) return;
    host.folderId = null;
    host.statuses.clear();
    host.tags?.clear();
    (host.element('browser-query') as HTMLInputElement).value = '';
    host.highlightFilters();
  }
  const { items, input: activeInput } = batch;
  const nodes = new Map<string, CatalogRow>();
  for (const row of items) nodes.set(row.id, row);
  host.nodes = nodes;
  host.total = batch.exactTotal ?? items.length;
  const target =
    createdId && host.nodes.has(createdId)
      ? createdId
      : host.activeId && host.nodes.has(host.activeId)
        ? host.activeId
        : (items[0]?.id ?? null);
  let nextCursor = batch.cursor;
  let hasMore = batch.hasMore;
  const exactTotal = batch.exactTotal;
  const sort = table.sortKey,
    direction = table.direction;
  table.setLoader?.(
    hasMore
      ? async () => {
          if (!hasMore || sequence !== host.sequence || !host.visible) return;
          const page: CatalogPage = await window.reading.request<CatalogPage>('catalog', {
            ...activeInput,
            sort,
            direction,
            offset: host.nodes.size,
            limit: reviewPageSize,
            countTotal: false,
            ...(nextCursor ? { cursor: nextCursor } : {}),
          });
          if (sequence !== host.sequence || !host.visible) return;
          const fresh: CatalogRow[] = [];
          for (const row of page.items) {
            if (!host.nodes.has(row.id)) {
              host.nodes.set(row.id, row);
              fresh.push(row);
            }
          }
          nextCursor = page.nextCursor ?? null;
          hasMore = !(page.items.length < page.limit || (exactTotal !== undefined && host.nodes.size >= exactTotal));
          if (!hasMore) table.setLoader?.(null);
          host.total = exactTotal ?? host.nodes.size;
          if (fresh.length) {
            table.appendRows?.(fresh);
            host.highlight();
          }
        }
      : null,
  );
  table.setRows(items, target);
  host.activeId = target;
  host.selectedIds = new Set(target ? [target] : []);
  host.highlight();
  await host.showInformation();
}

export interface BrowserOpenHost extends BrowserReloadHost {
  visible: boolean;
  zone: BrowserZone;
  pickOptions: CardPickOptions | null;
  reviewTable: ReviewBrowserTable | null;
  groupOpen: Record<string, boolean>;
  expandedDecks: Set<string>;
  ratio: number;
  readonly host: HTMLElement;
  readonly rule: HTMLElement;
  readonly filters: HTMLElement;
  element(id: string): HTMLElement;
  beforeOpen(): Promise<void>;
  setVisibility(visible: boolean): void;
  updateSelection(ids: string[], active: string | null): void;
  openWindow(id: string): void;
  context(row: { id: string; kind: CatalogRow['kind']; deletedAt: string | null }, event: MouseEvent): void;
  hasConflict(id: string): boolean;
  applyRatio(): void;
  refreshFolders(): Promise<void>;
  loadConflicts(): Promise<void>;
  openConflict(id: string): Promise<void>;
  runReload(): void;
}

export async function syncBrowserViewMode(host: BrowserOpenHost, openSequence: number): Promise<boolean> {
  const flat = host.zone === 'review' || host.zone === 'all';
  const tablePane = host.element('browser-table-pane');
  tablePane.hidden = !flat;
  const treePane = host.host.querySelector<HTMLElement>('.browser-tree-pane');
  if (treePane) treePane.hidden = flat;
  host.element('browser-expand').hidden = flat;
  if (flat) {
    const needLoad = !host.reviewTable;
    host.reviewTable ??= new ReviewBrowserTable(tablePane, {
      select: (ids, id) => host.updateSelection(ids, id),
      open: row => {
        if (!row.deletedAt && row.kind !== 'folder') host.openWindow(row.id);
      },
      context: (row, event) => host.context(row, event),
      sort: () => host.runReload(),
      hasConflict: id => host.hasConflict(id),
    });
    if (needLoad) {
      await host.reviewTable.loadSettings();
      if (!host.visible || openSequence !== host.sequence) return false;
    }
  }
  return true;
}

export async function openBrowser(
  host: BrowserOpenHost,
  status?: 'conflict',
  initialId?: string | null,
  zone: BrowserZone = 'main',
): Promise<void> {
  await host.beforeOpen();
  host.visible = true;
  const openSequence = ++host.sequence;
  host.host.hidden = false;
  host.rule.hidden = false;
  host.filters.hidden = false;
  host.setVisibility(true);
  host.pickOptions = await window.reading.cardPickerOptions();
  if (!host.visible || openSequence !== host.sequence) return;
  host.zone = host.pickOptions ? 'main' : zone;
  const flat = host.zone === 'review' || host.zone === 'all';
  if (!(await syncBrowserViewMode(host, openSequence))) return;
  const [layout, ratio, width] = await Promise.all([
    window.reading.request<{ groups?: Record<string, boolean>; decks?: string[] } | null>('settingGet', {
      key: 'browserFilterLayout',
    }),
    window.reading.request<number>('settingGet', { key: 'browserSplit' }),
    window.reading.request<number>('settingGet', { key: 'browserEditorWidth' }),
  ]);
  if (!host.visible || openSequence !== host.sequence) return;
  if (layout) {
    host.groupOpen = { ...host.groupOpen, ...layout.groups };
    host.expandedDecks = new Set(layout.decks ?? []);
  }
  if (ratio) host.ratio = Math.max(22, Math.min(65, ratio));
  host.applyRatio();
  if (width >= 280) host.host.style.setProperty('--browser-editor-width', Math.round(width) + 'px');
  if (host.pickOptions) {
    host.folderId = null;
    host.kinds.clear();
    host.statuses.clear();
  } else if (status === 'conflict') {
    host.folderId = null;
    host.kinds.clear();
    host.statuses = new Set(['conflict']);
  }
  await host.refreshFolders();
  if (!host.visible || openSequence !== host.sequence) return;
  await host.loadConflicts().catch(() => {});
  if (!host.visible || openSequence !== host.sequence) return;
  await reloadBrowser(host, true);
  if (!host.visible) return;
  const postReloadSequence = host.sequence;
  if (initialId && host.nodes.has(initialId)) {
    if (flat) host.reviewTable?.focus(initialId);
    else {
      await host.cardTree.reveal(initialId);
      if (!host.visible || postReloadSequence !== host.sequence) return;
      host.activeId = initialId;
      host.selectedIds = new Set([initialId]);
      host.highlight();
      await host.showInformation();
    }
    if (!host.visible || postReloadSequence !== host.sequence) return;
    if (status === 'conflict' && host.hasConflict(initialId)) await host.openConflict(initialId);
  }
  if (!host.visible || postReloadSequence !== host.sequence) return;
  (host.element('browser-query') as HTMLInputElement).focus();
}
