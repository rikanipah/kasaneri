/** 建立可筛选的目录投影，查询树分支及可见路径。 */
import { t } from '../core/i18n';
import type { ChildrenPage, DirectoryBranch, TreeNode } from '../core/model';
import { Repository, treeColumns, treeMetadataColumns } from '../data/database';
export type DirectoryType = 'topic' | 'material' | 'cloze';

interface ProjectedEntry {
  id: string;
  parentId: string | null;
  position: number;
}

interface ProjectionCache {
  byParent: Map<string | null, ProjectedEntry[]>;
  parentOf: Map<string, string | null>;
}

export class DirectoryProjection {
  private projections = new Map<string, ProjectionCache>();
  constructor(private repository: Repository) {}
  invalidate() {
    this.projections.clear();
  }

  private prepare(input: unknown): ProjectionCache | null {
    if (!Array.isArray(input)) return null;
    const types = [...new Set(input)];
    if (types.some(type => !['topic', 'material', 'cloze'].includes(type))) throw Error(t('目录筛选无效。'));
    if (types.length === 3) return null;

    const key = types.sort().join(',') || 'none';
    const existing = this.projections.get(key);
    if (existing) return existing;

    const visible = new Set<string>(['folder', ...types]);
    type RawNode = { parentId: string | null; folderId: string | null; position: number; visible: boolean };
    const nodes = new Map<string, RawNode>();
    for (const row of this.repository
      .query('SELECT id,parent_id AS parentId,folder_id AS folderId,kind,position FROM nodes WHERE deleted_at IS NULL')
      .iterate() as Iterable<{
      id: string;
      parentId: string | null;
      folderId: string | null;
      kind: string;
      position: number;
    }>) {
      nodes.set(String(row.id), {
        parentId: row.parentId === null ? null : String(row.parentId),
        folderId: row.folderId === null ? null : String(row.folderId),
        position: Number(row.position),
        visible: visible.has(String(row.kind)),
      });
    }

    const hiddenParents = new Map<string, string | null>();
    const chain: string[] = [];
    const byParent = new Map<string | null, ProjectedEntry[]>();
    const parentOf = new Map<string, string | null>();

    for (const [id, node] of nodes) {
      if (!node.visible) continue;
      let ancestorId = node.parentId;
      if (ancestorId !== null) {
        while (ancestorId !== null) {
          const ancestor = nodes.get(ancestorId);
          if (!ancestor) {
            ancestorId = null;
            break;
          }
          if (ancestor.visible) break;
          const cached = hiddenParents.get(ancestorId);
          if (cached !== undefined) {
            ancestorId = cached;
            break;
          }
          hiddenParents.set(ancestorId, null);
          chain.push(ancestorId);
          ancestorId = ancestor.parentId;
        }
        if (ancestorId !== null) for (const hiddenId of chain) hiddenParents.set(hiddenId, ancestorId);
        chain.length = 0;
      }
      const parentId =
        node.parentId === null ? null : ancestorId === null || ancestorId === id ? node.folderId : ancestorId;
      parentOf.set(id, parentId);
      let list = byParent.get(parentId);
      if (!list) {
        list = [];
        byParent.set(parentId, list);
      }
      list.push({ id, parentId, position: node.position });
    }

    for (const list of byParent.values()) {
      list.sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    }

    const cache: ProjectionCache = { byParent, parentOf };
    if (this.projections.size >= 8) this.projections.clear();
    this.projections.set(key, cache);
    return cache;
  }

  children(
    input: { parentId?: string | null; cursor?: ChildrenPage['cursor']; limit?: number; types?: DirectoryType[] } = {},
  ): ChildrenPage {
    const cache = this.prepare(input.types);
    if (!cache) return this.repository.children(input);
    const limit = Math.max(1, Math.min(250, input.limit || 150));
    const list = cache.byParent.get(input.parentId || null) ?? [];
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
    const idsJson = JSON.stringify(slice.map(entry => entry.id));
    const rows = this.repository
      .query(`SELECT ${treeColumns} FROM nodes n
      WHERE n.id IN(SELECT value FROM json_each(?)) AND n.deleted_at IS NULL`)
      .all(idsJson) as unknown as TreeNode[];
    const byId = new Map(rows.map(row => [String(row.id), row]));
    const items: TreeNode[] = [];
    for (const entry of slice) {
      const node = byId.get(entry.id);
      if (node) items.push({ ...node, hasChildren: cache.byParent.has(entry.id) });
    }
    const last = items.at(-1);
    return { items, cursor: hasMore && last ? { position: last.position, id: last.id } : null };
  }

  branches(types?: DirectoryType[], maxNodes?: number): DirectoryBranch[] {
    const cache = this.prepare(types);
    const cap =
      typeof maxNodes === 'number' && Number.isFinite(maxNodes) && maxNodes > 0 ? Math.floor(maxNodes) : Infinity;
    const groups = new Map<string | null, TreeNode[]>();
    let count = 0;

    if (!cache) {
      for (const row of this.repository
        .query(`SELECT ${treeColumns} FROM nodes n
        WHERE n.deleted_at IS NULL ORDER BY n.parent_id,n.position,n.id`)
        .iterate() as Iterable<TreeNode>) {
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

    const rowById = new Map<string, TreeNode>();
    for (const row of this.repository
      .query(`SELECT ${treeColumns} FROM nodes n WHERE n.deleted_at IS NULL`)
      .iterate() as Iterable<TreeNode>) {
      if (cache.parentOf.has(String(row.id))) rowById.set(String(row.id), row);
    }
    for (const [parentId, entries] of cache.byParent) {
      const items: TreeNode[] = [];
      for (const entry of entries) {
        if (++count > cap) break;
        const node = rowById.get(entry.id);
        if (node) items.push({ ...node, hasChildren: cache.byParent.has(entry.id) });
      }
      if (items.length) groups.set(parentId, items);
      if (count >= cap) break;
    }
    return [...groups].map(([parentId, items]) => ({ parentId, items }));
  }

  removalRoots(ids: string[]): { selected: number; roots: TreeNode[] } {
    const rows = this.repository
      .query(`WITH RECURSIVE selected(id,parent_id) AS (
      SELECT id,parent_id FROM nodes WHERE id IN (SELECT value FROM json_each(?)) AND deleted_at IS NULL
    ), ancestors(origin,id) AS (
      SELECT id,parent_id FROM selected WHERE parent_id IS NOT NULL
      UNION
      SELECT a.origin,n.parent_id FROM ancestors a JOIN nodes n ON n.id=a.id
      WHERE n.parent_id IS NOT NULL AND a.id NOT IN (SELECT id FROM selected)
    ), covered(origin) AS (
      SELECT DISTINCT a.origin FROM ancestors a JOIN selected s ON s.id=a.id WHERE a.origin<>a.id
    )
    SELECT ${treeMetadataColumns},c.origin IS NULL AS isRoot FROM selected s JOIN nodes n ON n.id=s.id
    LEFT JOIN covered c ON c.origin=s.id ORDER BY n.position,n.id`)
      .all(JSON.stringify(ids)) as unknown as Array<TreeNode & { isRoot: number }>;
    return { selected: rows.length, roots: rows.flatMap(({ isRoot, ...node }) => (isRoot ? [node] : [])) };
  }

  path(id: string, types?: DirectoryType[]): TreeNode[] {
    const cache = this.prepare(types);
    if (!cache) return this.repository.path(id);
    const node = this.repository.query('SELECT folder_id FROM nodes WHERE id=? AND deleted_at IS NULL').get(id);
    if (!node) return [];
    let cursor: string | null = cache.parentOf.has(id) ? id : String(node.folder_id || '') || null;
    const result: TreeNode[] = [],
      seen = new Set<string>();
    while (cursor) {
      if (seen.has(cursor)) throw Error(t('目录包含循环。'));
      seen.add(cursor);
      const row = this.repository
        .query(`SELECT ${treeColumns} FROM nodes n WHERE n.id=? AND n.deleted_at IS NULL`)
        .get(cursor) as unknown as TreeNode | undefined;
      if (!row) break;
      result.unshift({ ...row, hasChildren: cache.byParent.has(cursor) });
      cursor = cache.parentOf.get(cursor) ?? null;
    }
    return result;
  }
}
