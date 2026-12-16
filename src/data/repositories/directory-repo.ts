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

export class DirectoryRepository {
  constructor(private readonly sql: SqlCore) {}

  /** 配置只需牌组层级，展开标记留给树查询，避免逐牌组探测卡片归属。 */
  listReviewDecks(): FolderInfo[] {
    const rows = this.sql
      .query(
        `SELECT id,title,parent_id AS parentId FROM review_decks
        WHERE deleted_at IS NULL ORDER BY parent_id,position,id`,
      )
      .iterate() as Iterable<FolderInfo>;
    return Array.from(rows, ({ id, title, parentId }) => ({ id, title, parentId }));
  }

  listDeckOverrides(): Array<{ folderId: string; rawOverrides: string }> {
    return (
      this.sql.query('SELECT folder_id,overrides FROM deck_settings').all() as Array<{
        folder_id: unknown;
        overrides: unknown;
      }>
    ).map(row => ({ folderId: String(row.folder_id), rawOverrides: String(row.overrides) }));
  }

  hasAnyHoldCard(): boolean {
    return Boolean(
      this.sql
        .query(
          "SELECT 1 FROM node_tags t JOIN nodes n ON n.id=t.node_id WHERE t.tag='hold' AND n.deleted_at IS NULL AND n.kind<>'folder' LIMIT 1",
        )
        .get(),
    );
  }

  listActiveCardHoldState(ids: readonly string[]): { cardIds: string[]; holdIds: Set<string> } {
    if (!ids.length) return { cardIds: [], holdIds: new Set() };
    const rows = this.sql
      .query(
        `SELECT n.id, EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS onHold
        FROM nodes n
        WHERE n.id IN (SELECT value FROM json_each(?)) AND n.deleted_at IS NULL AND n.kind<>'folder'`,
      )
      .all(JSON.stringify([...new Set(ids)])) as Array<{ id: unknown; onHold: unknown }>;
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
      this.sql
        .query(
          `SELECT n.id,n.parent_id AS parentId,n.folder_id AS folderId,n.kind,n.position,
            EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS hold
          FROM nodes n WHERE n.id IN (SELECT value FROM json_each(?)) AND n.deleted_at IS NULL`,
        )
        .all(JSON.stringify(ids)) as Array<Omit<DirectoryNodeRow, 'hold'> & { hold: number }>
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
    return this.sql
      .query("SELECT id,parent_id AS parentId,position FROM nodes WHERE deleted_at IS NULL AND kind='folder'")
      .all() as Array<{ id: string; parentId: string | null; position: number }>;
  }

  iterateFolderCards(folderId: string): Iterable<DirectoryNodeRow> {
    const raw = this.sql
      .query(
        `SELECT n.id,n.parent_id AS parentId,n.folder_id AS folderId,n.kind,n.position,
          EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS hold
        FROM nodes n WHERE n.deleted_at IS NULL AND n.folder_id = ? ORDER BY n.position, n.id`,
      )
      .iterate(folderId) as Iterable<Omit<DirectoryNodeRow, 'hold'> & { hold: number }>;
    return (function* () {
      for (const row of raw) yield { ...row, hold: Boolean(row.hold) };
    })();
  }

  folderHasCardKinds(folderId: string, types: string[]): boolean {
    if (!types.length) return false;
    const placeholders = types.map(() => '?').join(',');
    return Boolean(
      this.sql
        .query(
          `SELECT 1 FROM nodes n WHERE n.folder_id = ? AND n.deleted_at IS NULL AND n.kind IN (${placeholders})
            AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') LIMIT 1`,
        )
        .get(folderId, ...types),
    );
  }

  listTreeNodesByIds(ids: string[]): TreeNode[] {
    if (!ids.length) return [];
    return (
      this.sql
        .query(`SELECT ${treeColumns} FROM nodes n
      WHERE n.id IN(SELECT value FROM json_each(?)) AND n.deleted_at IS NULL`)
        .all(JSON.stringify(ids)) as Array<Omit<TreeNode, 'hasChildren'> & { hasChildren: number }>
    ).map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) }));
  }

  iterateAllTreeNodes(): Iterable<TreeNode> {
    return this.sql
      .query(`SELECT ${treeColumns} FROM nodes n
        WHERE n.deleted_at IS NULL ORDER BY n.parent_id,n.position,n.id`)
      .iterate() as Iterable<TreeNode>;
  }

  removalRoots(ids: string[]): Array<TreeNode & { isRoot: number }> {
    return (
      this.sql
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
        .all(JSON.stringify(ids)) as Array<Omit<TreeNode, 'hasChildren'> & { hasChildren: number; isRoot: number }>
    ).map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) }));
  }

  getTreeNode(id: string): TreeNode | undefined {
    return this.sql.query(`SELECT ${treeColumns} FROM nodes n WHERE n.id=? AND n.deleted_at IS NULL`).get(id) as
      | TreeNode
      | undefined;
  }
}
