/** 复习牌组与体系文件夹的 SQL 表配置与树行投影辅助函数。 */
import { assertHoldBatchAllowed } from '../../core/hold-guard';
import { t } from '../../core/i18n';
import type { StatementSync } from 'node:sqlite';
import {
  DEFAULT_REVIEW_DECK_ID,
  DEFAULT_SYSTEM_FOLDER_ID,
  isReviewDeckId,
  isSystemFolderId,
  type TreeNode,
  type ZoneKind,
} from '../../core/model';

export const review = {
  containers: 'review_decks',
  memberships: 'review_cards',
  containerId: 'review_deck_id',
  containerScope: 'review_deck' as const,
  membershipScope: 'review_deck_card' as const,
  cardKind: 'cloze',
  cardPosition: 'n.position',
  defaultId: DEFAULT_REVIEW_DECK_ID,
  isContainerId: isReviewDeckId,
} as const;

export const system = {
  containers: 'system_folders',
  memberships: 'system_cards',
  containerId: 'folder_id',
  containerScope: 'system_folder' as const,
  membershipScope: 'system_card' as const,
  cardKind: 'material',
  cardPosition: 'm.position',
  defaultId: DEFAULT_SYSTEM_FOLDER_ID,
  isContainerId: isSystemFolderId,
} as const;

export type ZoneTables = typeof review | typeof system;
export type TreeRow = Omit<TreeNode, 'hasChildren'> & {
  hasChildren: number;
  cardRow: number;
  createdAt: string | number;
};
export type Positioned = { id: string; position: number };

export function zoneTables(zone: ZoneKind): ZoneTables {
  if (zone === 'review') return review;
  if (zone === 'system') return system;
  throw Error(t('无效请求。'));
}

export function titleText(title: string): string {
  if (typeof title !== 'string' || !title.trim()) throw Error(t('名称不能为空。'));
  return title.trim();
}

const NOT_HOLD_SQL = "AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold')";

export function containerRows(zone: ZoneTables, excludeHold = false): string {
  const holdFilter = excludeHold ? ` ${NOT_HOLD_SQL}` : '';
  return `SELECT c.id,c.parent_id AS parentId,NULL AS folderId,NULL AS priority,NULL AS sourceId,
    'folder' AS kind,c.title,c.position,0 AS cardRow,c.created_at AS createdAt,NULL AS dueAt,
    (EXISTS(SELECT 1 FROM ${zone.containers} child WHERE child.parent_id=c.id AND child.deleted_at IS NULL)
      OR EXISTS(SELECT 1 FROM ${zone.memberships} m JOIN nodes n ON n.id=m.node_id
        WHERE m.${zone.containerId}=c.id AND n.kind='${zone.cardKind}' AND n.deleted_at IS NULL${holdFilter})) AS hasChildren
    FROM ${zone.containers} c WHERE c.deleted_at IS NULL`;
}

export function cardRows(zone: ZoneTables, excludeHold = false): string {
  const holdFilter = excludeHold ? ` ${NOT_HOLD_SQL}` : '';
  const parentExpr = zone === system ? 'COALESCE(m.parent_card_id,m.folder_id)' : 'm.' + zone.containerId;
  const hasChildrenExpr =
    zone === system
      ? `EXISTS(SELECT 1 FROM system_cards sc JOIN nodes cn ON cn.id=sc.node_id WHERE sc.parent_card_id=n.id AND cn.kind='material' AND cn.deleted_at IS NULL${
          excludeHold ? " AND NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=cn.id AND ht.tag='hold')" : ''
        })`
      : '0';
  return `SELECT n.id,${parentExpr} AS parentId,m.${zone.containerId} AS folderId,n.priority,n.source_id AS sourceId,
    n.kind,n.title,${zone.cardPosition} AS position,1 AS cardRow,
    n.created_at AS createdAt,${zone === review ? 'CASE WHEN m.enabled THEN m.due_at END' : 'NULL'} AS dueAt,${hasChildrenExpr} AS hasChildren
    FROM ${zone.memberships} m JOIN nodes n ON n.id=m.node_id
    JOIN ${zone.containers} c ON c.id=m.${zone.containerId}
    WHERE n.kind='${zone.cardKind}' AND n.deleted_at IS NULL AND c.deleted_at IS NULL${holdFilter}`;
}

/** 体系树可见投影 CTE：隐藏留存判断卡，并将其非留存后代安全上提至最近可见祖先或所属体系文件夹。 */
export const VISIBLE_SYSTEM_CARDS_CTE = `WITH RECURSIVE anc(node_id,cur_parent,folder_id) AS (
  SELECT m.node_id,m.parent_card_id,m.folder_id
  FROM system_cards m JOIN nodes n ON n.id=m.node_id
  WHERE n.kind='material' AND n.deleted_at IS NULL ${NOT_HOLD_SQL}
  UNION
  SELECT a.node_id,pm.parent_card_id,a.folder_id
  FROM anc a JOIN system_cards pm ON pm.node_id=a.cur_parent
  WHERE a.cur_parent IS NOT NULL
    AND EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=a.cur_parent AND ht.tag='hold')
), resolved_system_cards(node_id,parent_id,folder_id) AS (
  SELECT node_id,COALESCE(cur_parent,folder_id),folder_id
  FROM anc
  WHERE cur_parent IS NULL
     OR NOT EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=cur_parent AND ht.tag='hold')
)`;

export function visibleSystemCardRows(): string {
  return `SELECT n.id,r.parent_id AS parentId,m.folder_id AS folderId,n.priority,n.source_id AS sourceId,
    n.kind,n.title,m.position AS position,1 AS cardRow,n.created_at AS createdAt,NULL AS dueAt,
    EXISTS(SELECT 1 FROM resolved_system_cards ch WHERE ch.parent_id=n.id) AS hasChildren
    FROM resolved_system_cards r
    JOIN system_cards m ON m.node_id=r.node_id
    JOIN nodes n ON n.id=r.node_id
    JOIN system_folders c ON c.id=m.folder_id
    WHERE n.kind='material' AND n.deleted_at IS NULL AND c.deleted_at IS NULL`;
}

export function zoneChildrenSql(zone: ZoneKind, tables: ZoneTables, hasParent: boolean, hasCursor: boolean): string {
  const cte = zone === 'system' && hasParent ? `${VISIBLE_SYSTEM_CARDS_CTE} ` : '';
  const cards = !hasParent
    ? ''
    : zone === 'system'
      ? ` UNION ALL ${visibleSystemCardRows()} AND r.parent_id=?`
      : ` UNION ALL ${cardRows(tables, true)} AND c.id=?`;
  return `${cte}SELECT * FROM (${containerRows(tables, true)} AND c.parent_id IS ?${cards}) ${
    hasCursor ? 'WHERE (cardRow,position,id)>(?,?,?)' : ''
  } ORDER BY cardRow,position,id LIMIT ?`;
}

export function zoneBranchesSql(zone: ZoneKind, tables: ZoneTables): string {
  return zone === 'system'
    ? `${VISIBLE_SYSTEM_CARDS_CTE} ${containerRows(tables, true)} UNION ALL ${visibleSystemCardRows()} ORDER BY parentId,cardRow,position,id`
    : `${containerRows(tables, true)} UNION ALL ${cardRows(tables, true)} ORDER BY parentId,cardRow,position,id`;
}

// 位置路径只含结构信息，不能把本机排程和导入时间带入跨库路径比较。
export function groupZoneBranches(
  rows: TreeRow[],
  filterRoot: (root: TreeNode[]) => TreeNode[],
): Array<{ parentId: string | null; items: TreeNode[] }> {
  const groups = new Map<string | null, TreeNode[]>();
  for (const row of rows) {
    const items = groups.get(row.parentId);
    if (items) items.push(displayNode(row));
    else groups.set(row.parentId, [displayNode(row)]);
  }
  const root = groups.get(null);
  if (root) groups.set(null, filterRoot(root));
  return [...groups].map(([parentId, items]) => ({ parentId, items }));
}

export function treeNode({ cardRow: _, hasChildren, createdAt: _created, dueAt: _due, ...row }: TreeRow): TreeNode {
  return { ...row, hasChildren: Boolean(hasChildren) };
}

export function displayNode(row: TreeRow): TreeNode {
  const createdTime = typeof row.createdAt === 'number' ? row.createdAt : Date.parse(row.createdAt);
  return { ...treeNode(row), createdTime, dueAt: row.dueAt };
}

const childrenSql = (zone: ZoneTables) =>
  `SELECT 1 FROM ${zone.containers} WHERE parent_id=? AND deleted_at IS NULL
         UNION ALL
         SELECT 1 FROM ${zone.memberships} m JOIN nodes n ON n.id=m.node_id
         WHERE m.${zone.containerId}=? AND n.kind='${zone.cardKind}' AND n.deleted_at IS NULL
         LIMIT 1` as const;
const holdSql = `SELECT n.id, EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS onHold
       FROM nodes n WHERE n.id IN (SELECT value FROM json_each(?)) AND n.deleted_at IS NULL AND n.kind<>'folder'`;

export function hasRawZoneChildren(
  sql: { query(text: ReturnType<typeof childrenSql>): Pick<StatementSync, 'get'> },
  zone: ZoneTables,
  id: string,
): boolean {
  return Boolean(sql.query(childrenSql(zone)).get(id, id));
}

export function assertZoneMoveNotBlockedByHold(
  sql: { query(text: typeof holdSql): Pick<StatementSync, 'all'> },
  ids: readonly string[],
): void {
  const rows = sql.query(holdSql).all(JSON.stringify(ids));
  const cardIds: string[] = [];
  const holdIds = new Set<string>();
  for (const row of rows) {
    const id = String(row.id);
    cardIds.push(id);
    if (row.onHold) holdIds.add(id);
  }
  assertHoldBatchAllowed(cardIds, holdIds, 'move');
}
