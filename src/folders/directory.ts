/** 建立可筛选的目录投影，查询树分支及可见路径。 */
import { assertHoldBatchAllowed } from '../core/hold-guard';
import { t } from '../core/i18n';
import type { ChildrenPage, DirectoryBranch, DomainRepository, TreeNode } from '../core/model';
export type DirectoryType = 'topic' | 'material' | 'cloze';

const DIRECTORY_TYPES: DirectoryType[] = ['topic', 'material', 'cloze'];
/** 单个文件夹局部卡片投影的常驻上限，超出后淘汰最久未用的文件夹。 */
const MAX_CACHED_FOLDERS = 32;
/** 祖先链单行缓存的容量上限，避免长时间会话无限累积。 */
const MAX_CACHED_ROWS = 4096;

interface ProjectedEntry {
  id: string;
  parentId: string | null;
  position: number;
}

interface NodeRow {
  id: string;
  parentId: string | null;
  folderId: string | null;
  kind: string;
  position: number;
  hold: boolean;
}

/** 全库文件夹骨架，行数只与文件夹数量相关，与卡片总量无关。 */
interface FolderSkeleton {
  ids: Set<string>;
  order: string[];
  subfolders: Map<string | null, ProjectedEntry[]>;
  parentOf: Map<string, string | null>;
}

/** 单个文件夹内部的卡片投影。 */
interface FolderCards {
  byParent: Map<string, ProjectedEntry[]>;
  parentOf: Map<string, string | null>;
}

const orderOf = (a: ProjectedEntry, b: ProjectedEntry) =>
  a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function mergeOrdered(left: ProjectedEntry[], right: ProjectedEntry[]): ProjectedEntry[] {
  if (!left.length) return right;
  if (!right.length) return left;
  const merged: ProjectedEntry[] = [];
  let i = 0;
  let j = 0;
  while (i < left.length && j < right.length) merged.push(orderOf(left[i], right[j]) <= 0 ? left[i++] : right[j++]);
  while (i < left.length) merged.push(left[i++]);
  while (j < right.length) merged.push(right[j++]);
  return merged;
}

type ProjectionQuery =
  | 'hasAnyHoldCard'
  | 'loadNodeRows'
  | 'listFolderSkeletonRows'
  | 'iterateFolderCards'
  | 'folderHasCardKinds'
  | 'listTreeNodesByIds'
  | 'branchTimes'
  | 'iterateAllTreeNodes'
  | 'listActiveCardHoldState'
  | 'removalRoots'
  | 'getTreeNode';

interface ProjectionReader extends Pick<DomainRepository, 'children' | 'path'> {
  readonly directory: Readonly<Pick<DomainRepository['directory'], ProjectionQuery>>;
}

export class DirectoryProjection {
  private skeletons = new Map<string, FolderSkeleton>();
  private folders = new Map<string, FolderCards>();
  private rows = new Map<string, NodeRow | null>();
  constructor(private readonly repository: ProjectionReader) {}

  invalidate() {
    this.skeletons.clear();
    this.folders.clear();
    this.rows.clear();
  }

  /** 三色全选或无筛选条件且无留存判断卡时返回 null，直接走仓储原生查询。 */
  private normalize(input: unknown): { key: string; types: DirectoryType[] } | null {
    const hasHold = this.repository.directory.hasAnyHoldCard();
    if (!Array.isArray(input)) return hasHold ? { key: 'all-no-hold', types: [...DIRECTORY_TYPES] } : null;
    const types = [...new Set(input)] as DirectoryType[];
    if (types.some(type => !DIRECTORY_TYPES.includes(type))) throw Error(t('目录筛选无效。'));
    if (types.length === 3) return hasHold ? { key: 'all-no-hold', types: [...DIRECTORY_TYPES] } : null;
    types.sort();
    return { key: types.join(',') || 'none', types };
  }

  private load(ids: string[]): void {
    const missing = ids.filter(id => !this.rows.has(id));
    if (!missing.length) return;
    if (this.rows.size + missing.length > MAX_CACHED_ROWS) this.rows.clear();
    for (const id of missing) this.rows.set(id, null);
    for (const row of this.repository.directory.loadNodeRows(missing)) {
      this.rows.set(row.id, row);
    }
  }

  private folderOf(id: string): string | null {
    this.load([id]);
    const row = this.rows.get(id);
    return row && row.folderId ? String(row.folderId) : null;
  }

  private skeleton(key: string, types: DirectoryType[]): FolderSkeleton {
    const cached = this.skeletons.get(key);
    if (cached) return cached;
    const visible = new Set<string>(['folder', ...types]);
    const folders = new Map<string, ProjectedEntry>();
    const order: string[] = [];
    for (const row of this.repository.directory.listFolderSkeletonRows()) {
      const id = String(row.id);
      order.push(id);
      folders.set(id, {
        id,
        parentId: row.parentId === null ? null : String(row.parentId),
        position: Number(row.position),
      });
    }
    const parentOf = new Map<string, string | null>();
    const subfolders = new Map<string | null, ProjectedEntry[]>();
    for (const id of order) {
      const entry = folders.get(id) as ProjectedEntry;
      const parentId = this.folderParent(entry, visible, folders);
      parentOf.set(id, parentId);
      let list = subfolders.get(parentId);
      if (!list) {
        list = [];
        subfolders.set(parentId, list);
      }
      list.push({ id, parentId, position: entry.position });
    }
    for (const list of subfolders.values()) list.sort(orderOf);
    const skeleton: FolderSkeleton = { ids: new Set(order), order, subfolders, parentOf };
    if (this.skeletons.size >= 8) this.skeletons.clear();
    this.skeletons.set(key, skeleton);
    return skeleton;
  }

  /** 文件夹的投影父级：向上跳过隐藏祖先，断链与环一律回落到根级。 */
  private folderParent(
    entry: ProjectedEntry,
    visible: Set<string>,
    folders: Map<string, ProjectedEntry>,
  ): string | null {
    let ancestorId = entry.parentId;
    const seen = new Set<string>([entry.id]);
    while (ancestorId !== null) {
      if (seen.has(ancestorId)) return null;
      seen.add(ancestorId);
      if (folders.has(ancestorId)) return ancestorId;
      this.load([ancestorId]);
      const row = this.rows.get(ancestorId);
      if (!row) return null;
      if (visible.has(row.kind) && !row.hold) return ancestorId;
      ancestorId = row.parentId;
    }
    return null;
  }

  private projectCards(folderId: string, types: DirectoryType[], maxVisible?: number): FolderCards {
    if (!types.length) return { byParent: new Map(), parentOf: new Map() };
    const visible = new Set<string>(['folder', ...types]);
    const rows = new Map<string, NodeRow>();
    const rowBudget = maxVisible !== undefined ? Math.max(maxVisible * 2, maxVisible + 64) : Infinity;
    let visibleSeen = 0;
    for (const row of this.repository.directory.iterateFolderCards(folderId)) {
      const id = String(row.id);
      const kind = String(row.kind);
      const hold = Boolean(row.hold);
      rows.set(id, {
        id,
        parentId: row.parentId === null ? null : String(row.parentId),
        folderId,
        kind,
        position: Number(row.position),
        hold,
      });
      if (visible.has(kind) && !hold) visibleSeen++;
      if (visibleSeen >= maxVisible! && rows.size >= rowBudget) break;
    }
    const byParent = new Map<string, ProjectedEntry[]>();
    const parentOf = new Map<string, string | null>();
    for (const [id, row] of rows) {
      if (!visible.has(row.kind) || row.hold) continue;
      const parentId = this.cardParent(row, visible, rows) ?? folderId;
      parentOf.set(id, parentId);
      let list = byParent.get(parentId);
      if (!list) {
        list = [];
        byParent.set(parentId, list);
      }
      list.push({ id, parentId, position: row.position });
    }
    for (const list of byParent.values()) list.sort(orderOf);
    return { byParent, parentOf };
  }

  private cardParent(row: NodeRow, visible: Set<string>, local: Map<string, NodeRow>): string | null {
    let ancestorId = row.parentId;
    const seen = new Set<string>([row.id]);
    while (ancestorId !== null) {
      if (seen.has(ancestorId)) return null;
      seen.add(ancestorId);
      const ancestor = local.get(ancestorId);
      if (ancestor) {
        if (visible.has(ancestor.kind) && !ancestor.hold) return ancestorId;
        ancestorId = ancestor.parentId;
        continue;
      }
      this.load([ancestorId]);
      const cached = this.rows.get(ancestorId);
      if (!cached) return null;
      if (visible.has(cached.kind) && !cached.hold) return ancestorId;
      ancestorId = cached.parentId;
    }
    return null;
  }

  private cards(folderId: string, key: string, types: DirectoryType[]): FolderCards {
    const cacheKey = `${key}|${folderId}`;
    const cached = this.folders.get(cacheKey);
    if (cached) {
      this.folders.delete(cacheKey);
      this.folders.set(cacheKey, cached);
      return cached;
    }
    const cards = this.projectCards(folderId, types);
    if (this.folders.size >= MAX_CACHED_FOLDERS) {
      const oldest = this.folders.keys().next().value;
      if (oldest !== undefined) this.folders.delete(oldest);
    }
    this.folders.set(cacheKey, cards);
    return cards;
  }

  /** 单次覆盖索引探测该文件夹是否存在可见卡片，不展开内部卡片。 */
  private folderHasCards(folderId: string, types: DirectoryType[]): boolean {
    return this.repository.directory.folderHasCardKinds(folderId, types);
  }

  private withTimes(items: TreeNode[]) {
    const cards = items.filter(node => node.kind !== 'folder');
    if (!cards.length) return;
    const times = this.repository.directory.branchTimes(cards.map(node => node.id));
    for (const node of cards) node.branchTime = times.get(node.id);
  }

  children(
    input: { parentId?: string | null; cursor?: ChildrenPage['cursor']; limit?: number; types?: DirectoryType[] } = {},
  ): ChildrenPage {
    const page = this.page(input);
    this.withTimes(page.items);
    return page;
  }

  private page(
    input: { parentId?: string | null; cursor?: ChildrenPage['cursor']; limit?: number; types?: DirectoryType[] } = {},
  ): ChildrenPage {
    const filter = this.normalize(input.types);
    if (!filter) return this.repository.children(input);
    const { key, types } = filter;
    const limit = Math.max(1, Math.min(250, input.limit || 150));
    const parentId = input.parentId || null;
    const skeleton = this.skeleton(key, types);
    let cards: FolderCards | null = null;
    if (parentId !== null) {
      const folderId = skeleton.ids.has(parentId) ? parentId : this.folderOf(parentId);
      if (folderId) cards = this.cards(folderId, key, types);
    }
    const list = mergeOrdered(
      skeleton.subfolders.get(parentId) ?? [],
      (parentId !== null ? cards?.byParent.get(parentId) : undefined) ?? [],
    );
    let start = 0;
    if (input.cursor) {
      const { position, id } = input.cursor;
      let lo = 0,
        hi = list.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        const item = list[mid];
        if (item.position < position || (item.position === position && item.id <= id)) lo = mid + 1;
        else hi = mid;
      }
      start = lo;
    }
    const slice = list.slice(start, start + limit);
    const hasMore = start + limit < list.length;
    if (!slice.length) return { items: [], cursor: null };
    const rows = this.repository.directory.listTreeNodesByIds(slice.map(entry => entry.id));
    const byId = new Map(rows.map(row => [String(row.id), row]));
    const items: TreeNode[] = [];
    for (const entry of slice) {
      const node = byId.get(entry.id);
      if (!node) continue;
      const folder = skeleton.ids.has(entry.id);
      const hasChildren = folder
        ? skeleton.subfolders.has(entry.id) || this.folderHasCards(entry.id, types)
        : Boolean(cards?.byParent.has(entry.id)) || skeleton.subfolders.has(entry.id);
      items.push({ ...node, hasChildren });
    }
    const last = items.at(-1);
    return { items, cursor: hasMore && last ? { position: last.position, id: last.id } : null };
  }

  branches(types?: DirectoryType[], maxNodes?: number): DirectoryBranch[] {
    const groups = this.groups(types, maxNodes);
    this.withTimes(groups.flatMap(group => group.items));
    return groups;
  }

  private groups(types?: DirectoryType[], maxNodes?: number): DirectoryBranch[] {
    const cap =
      typeof maxNodes === 'number' && Number.isFinite(maxNodes) && maxNodes > 0 ? Math.floor(maxNodes) : Infinity;
    const filter = this.normalize(types);
    if (!filter) {
      const groups = new Map<string | null, TreeNode[]>();
      let count = 0;
      for (const row of this.repository.directory.iterateAllTreeNodes()) {
        if (++count > cap) break;
        const parentId = typeof row.parentId === 'string' ? row.parentId : null;
        let items = groups.get(parentId);
        if (!items) groups.set(parentId, (items = []));
        items.push({ ...row, hasChildren: false });
      }
      for (const items of groups.values()) {
        for (const node of items) node.hasChildren = groups.has(node.id);
      }
      return [...groups].map(([parentId, items]) => ({ parentId, items }));
    }

    const { key, types: kinds } = filter;
    const skeleton = this.skeleton(key, kinds);
    const groups = new Map<string | null, ProjectedEntry[]>();
    for (const [parentId, entries] of skeleton.subfolders) groups.set(parentId, entries);
    let loaded = 0;
    for (const folderId of skeleton.order) {
      if (loaded >= cap) break;
      const remaining = Math.max(1, cap - loaded);
      const cards = this.projectCards(folderId, kinds, remaining);
      for (const [parentId, entries] of cards.byParent) {
        const existing = groups.get(parentId);
        groups.set(parentId, existing ? mergeOrdered(existing, entries) : entries);
        loaded += entries.length;
      }
    }
    const ids = new Set<string>();
    for (const entries of groups.values()) {
      for (const entry of entries) {
        ids.add(entry.id);
        if (ids.size >= cap) break;
      }
      if (ids.size >= cap) break;
    }
    const rows = ids.size ? this.repository.directory.listTreeNodesByIds([...ids]) : [];
    const byId = new Map(rows.map(row => [String(row.id), row]));
    const result: DirectoryBranch[] = [];
    let count = 0;
    for (const [parentId, entries] of groups) {
      if (count >= cap) break;
      const items: TreeNode[] = [];
      for (const entry of entries) {
        if (count >= cap) break;
        const node = byId.get(entry.id);
        if (!node) continue;
        count++;
        items.push({
          ...node,
          hasChildren: groups.has(entry.id) || (skeleton.ids.has(entry.id) && this.folderHasCards(entry.id, kinds)),
        });
      }
      if (items.length) result.push({ parentId, items });
    }
    return result;
  }

  removalRoots(ids: string[]): { selected: number; roots: TreeNode[] } {
    const { cardIds, holdIds } = this.repository.directory.listActiveCardHoldState(ids);
    assertHoldBatchAllowed(cardIds, holdIds, 'delete');
    const rows = this.repository.directory.removalRoots(ids);
    return { selected: rows.length, roots: rows.flatMap(({ isRoot, ...node }) => (isRoot ? [node] : [])) };
  }

  path(id: string, types?: DirectoryType[]): TreeNode[] {
    const filter = this.normalize(types);
    if (!filter) return this.repository.path(id);
    const { key, types: kinds } = filter;
    const skeleton = this.skeleton(key, kinds);
    this.load([id]);
    const start = this.rows.get(id);
    if (!start) return [];
    let cursor: string | null;
    if (skeleton.ids.has(id)) cursor = id;
    else {
      const folderId = start.folderId;
      if (!folderId) return [];
      cursor = this.cards(folderId, key, kinds).parentOf.has(id) ? id : folderId;
    }
    const result: TreeNode[] = [],
      seen = new Set<string>();
    while (cursor) {
      if (seen.has(cursor)) throw Error(t('目录包含循环。'));
      seen.add(cursor);
      const row = this.repository.directory.getTreeNode(cursor);
      if (!row) break;
      const folder = skeleton.ids.has(cursor);
      const folderId = String(row.folderId || '') || null;
      const cards = folder || !folderId ? null : this.cards(folderId, key, kinds);
      const hasChildren = folder
        ? skeleton.subfolders.has(cursor) || this.folderHasCards(cursor, kinds)
        : Boolean(cards?.byParent.has(cursor)) || skeleton.subfolders.has(cursor);
      result.unshift({ ...row, hasChildren });
      cursor = folder ? (skeleton.parentOf.get(cursor) ?? null) : (cards?.parentOf.get(cursor) ?? folderId);
    }
    return result;
  }
}
