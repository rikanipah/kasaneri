/** 目录与牌组仓储：承接目录投影、牌组配置覆盖及树分支查询。 */
import type { FolderInfo, TreeNode } from '../../core/model';
import type { SqlCore } from '../connection';
import { treeColumns, treeMetadataColumns } from './node-repo';

export type DirectoryNodeRow = {
  id: string;
  parentId: string | null;
  folderId: string | null;
  kind: string;
  position: number;
  hold: boolean;
};

const reviewDecksSql = `SELECT id,title,parent_id AS parentId FROM review_decks
        WHERE deleted_at IS NULL ORDER BY parent_id,position,id`;
const deckOverridesSql = 'SELECT folder_id,overrides FROM deck_settings';
const anyHoldSql =
  "SELECT 1 FROM node_tags t JOIN nodes n ON n.id=t.node_id WHERE t.tag='hold' AND n.deleted_at IS NULL AND n.kind<>'folder' LIMIT 1";
const cardHoldSql = `SELECT n.id, EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS onHold
        FROM nodes n
        WHERE n.id IN (SELECT value FROM json_each(?)) AND n.deleted_at IS NULL AND n.kind<>'folder'`;
const nodeRowsSql = `SELECT n.id,n.parent_id AS parentId,n.folder_id AS folderId,n.kind,n.position,
            EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS hold
          FROM nodes n WHERE n.id IN (SELECT value FROM json_each(?)) AND n.deleted_at IS NULL`;
const folderSkeletonSql =
  "SELECT id,parent_id AS parentId,position FROM nodes WHERE deleted_at IS NULL AND kind='folder'";
const folderCardsSql = `SELECT n.id,n.parent_id AS parentId,n.folder_id AS folderId,n.kind,n.position,
          EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS hold
        FROM nodes n WHERE n.deleted_at IS NULL AND n.folder_id = ? ORDER BY n.position, n.id`;
const folderKindsSql = (placeholders: string) =>
  `SELECT 1 FROM nodes n WHERE n.folder_id = ? AND n.deleted_at IS NULL AND n.kind IN (${placeholders})
            AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') LIMIT 1` as const;
const branchTimesSql = `WITH RECURSIVE subtree(id) AS (
  SELECT value FROM json_each(?)
  UNION
  SELECT n.id FROM nodes n JOIN subtree s ON n.parent_id=s.id
    WHERE n.deleted_at IS NULL AND n.kind<>'folder'
) SELECT n.id,n.parent_id AS parent,n.created_at AS stamp
  FROM subtree s JOIN nodes n ON n.id=s.id
  WHERE n.deleted_at IS NULL AND n.kind<>'folder'`;
const treeNodesSql = `SELECT ${treeColumns} FROM nodes n
      WHERE n.id IN(SELECT value FROM json_each(?)) AND n.deleted_at IS NULL` as const;
const allTreeNodesSql = `SELECT ${treeColumns} FROM nodes n
        WHERE n.deleted_at IS NULL ORDER BY n.parent_id,n.position,n.id` as const;
const removalRootsSql = `WITH RECURSIVE selected(id,parent_id) AS (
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
    LEFT JOIN covered c ON c.origin=s.id ORDER BY n.position,n.id` as const;
const treeNodeSql = `SELECT ${treeColumns} FROM nodes n WHERE n.id=? AND n.deleted_at IS NULL` as const;
type Reader<Sql extends string, Method extends 'get' | 'all' | 'iterate'> = {
  readonly query: (sql: Sql) => Pick<ReturnType<SqlCore['query']>, Method>;
};
type DirectoryReader = Reader<typeof anyHoldSql | ReturnType<typeof folderKindsSql> | typeof treeNodeSql, 'get'> &
  Reader<
    | typeof deckOverridesSql
    | typeof cardHoldSql
    | typeof nodeRowsSql
    | typeof folderSkeletonSql
    | typeof branchTimesSql
    | typeof treeNodesSql
    | typeof removalRootsSql,
    'all'
  > &
  Reader<typeof reviewDecksSql | typeof folderCardsSql | typeof allTreeNodesSql, 'iterate'>;

export class DirectoryRepository {
  constructor(private readonly sql: DirectoryReader) {}

  /** 配置只需牌组层级，展开标记留给树查询，避免逐牌组探测卡片归属。 */
  listReviewDecks(): FolderInfo[] {
    const rows = this.sql.query(reviewDecksSql).iterate() as Iterable<FolderInfo>;
    return Array.from(rows, ({ id, title, parentId }) => ({ id, title, parentId }));
  }

  listDeckOverrides(): Array<{ folderId: string; rawOverrides: string }> {
    return (
      this.sql.query(deckOverridesSql).all() as Array<{
        folder_id: unknown;
        overrides: unknown;
      }>
    ).map(row => ({ folderId: String(row.folder_id), rawOverrides: String(row.overrides) }));
  }

  hasAnyHoldCard(): boolean {
    return Boolean(this.sql.query(anyHoldSql).get());
  }

  listActiveCardHoldState(ids: readonly string[]): { cardIds: string[]; holdIds: Set<string> } {
    if (!ids.length) return { cardIds: [], holdIds: new Set() };
    const rows = this.sql.query(cardHoldSql).all(JSON.stringify([...new Set(ids)])) as Array<{
      id: unknown;
      onHold: unknown;
    }>;
    const cardIds: string[] = [];
    const holdIds = new Set<string>();
    for (const row of rows) {
      const id = String(row.id);
      cardIds.push(id);
      if (row.onHold) holdIds.add(id);
    }
    return { cardIds, holdIds };
  }

  loadNodeRows(ids: string[]): DirectoryNodeRow[] {
    if (!ids.length) return [];
    return (
      this.sql.query(nodeRowsSql).all(JSON.stringify(ids)) as Array<Omit<DirectoryNodeRow, 'hold'> & { hold: number }>
    ).map(row => ({
      id: String(row.id),
      parentId: row.parentId === null ? null : String(row.parentId),
      folderId: row.folderId === null ? null : String(row.folderId),
      kind: String(row.kind),
      position: Number(row.position),
      hold: Boolean(row.hold),
    }));
  }

  listFolderSkeletonRows(): Array<{ id: string; parentId: string | null; position: number }> {
    return this.sql.query(folderSkeletonSql).all() as Array<{ id: string; parentId: string | null; position: number }>;
  }

  iterateFolderCards(folderId: string): Iterable<DirectoryNodeRow> {
    const raw = this.sql.query(folderCardsSql).iterate(folderId) as Iterable<
      Omit<DirectoryNodeRow, 'hold'> & { hold: number }
    >;
    return (function* () {
      for (const row of raw) yield { ...row, hold: Boolean(row.hold) };
    })();
  }

  folderHasCardKinds(folderId: string, types: string[]): boolean {
    if (!types.length) return false;
    const placeholders = types.map(() => '?').join(',');
    return Boolean(this.sql.query(folderKindsSql(placeholders)).get(folderId, ...types));
  }

  listTreeNodesByIds(ids: string[]): TreeNode[] {
    if (!ids.length) return [];
    return (
      this.sql.query(treeNodesSql).all(JSON.stringify(ids)) as Array<
        Omit<TreeNode, 'hasChildren'> & { hasChildren: number }
      >
    ).map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) }));
  }

  branchTimes(ids: string[]): Map<string, number> {
    const times = new Map<string, number>();
    if (!ids.length) return times;
    const rows = this.sql.query(branchTimesSql).all(JSON.stringify(ids)) as Array<{
      id: string;
      parent: string | null;
      stamp: string;
    }>;
    const parents = new Map<string, string>();
    const remaining = new Map<string, number>();
    for (const { id, parent, stamp } of rows) {
      times.set(id, Date.parse(stamp) || 0);
      if (parent) {
        parents.set(id, parent);
        remaining.set(parent, (remaining.get(parent) ?? 0) + 1);
      }
    }
    // 从叶子逐层汇总，折叠状态不影响结果，深链也不递归调用。
    const queue = [...times.keys()].filter(id => !remaining.has(id));
    for (const id of queue) {
      const parent = parents.get(id);
      if (!parent || !times.has(parent)) continue;
      times.set(parent, Math.max(times.get(parent)!, times.get(id)!));
      const left = remaining.get(parent)! - 1;
      remaining.set(parent, left);
      if (!left) queue.push(parent);
    }
    return times;
  }

  iterateAllTreeNodes(): Iterable<TreeNode> {
    return this.sql.query(allTreeNodesSql).iterate() as Iterable<TreeNode>;
  }

  removalRoots(ids: string[]): Array<TreeNode & { isRoot: number }> {
    return (
      this.sql.query(removalRootsSql).all(JSON.stringify(ids)) as Array<
        Omit<TreeNode, 'hasChildren'> & { hasChildren: number; isRoot: number }
      >
    ).map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) }));
  }

  getTreeNode(id: string): TreeNode | undefined {
    return this.sql.query(treeNodeSql).get(id) as TreeNode | undefined;
  }
}
