/** 浏览目录仓储：承接卡片分页、游标定位、计数及树形过滤查询。 */
import type { StatementSync } from 'node:sqlite';
import type { CatalogTreeRow } from '../../core/model';

type CatalogCount =
  | `SELECT COALESCE(SUM(t.total),0) n FROM node_kind_totals t${string}`
  | `SELECT count(*) n FROM (SELECT 1 FROM nodes n${string} LIMIT ?)`;
type CatalogRows =
  | `SELECT n.id AS id${string}`
  | `SELECT n.id,n.title,n.kind,n.folder_id AS folderId,${string}`
  | `SELECT t.tag AS tag,COUNT(*) AS count FROM node_tags t${string}`
  | `WITH RECURSIVE hits(id) AS (${string} ORDER BY n.position,n.id`;

interface CatalogQuery {
  (sql: CatalogCount): Pick<StatementSync, 'get'>;
  (sql: CatalogRows): Pick<StatementSync, 'all'>;
}

export class CatalogRepository {
  blockedJson?: () => string;
  constructor(private readonly query: CatalogQuery) {}

  allTags(): Array<{ tag: string; count: number }> {
    const rows = this.query(
      `SELECT t.tag AS tag,COUNT(*) AS count FROM node_tags t JOIN nodes n ON n.id=t.node_id
      WHERE n.deleted_at IS NULL AND n.kind!='folder' GROUP BY t.tag ORDER BY t.tag`,
    ).all() as Array<{ tag: string; count: number }>;
    return rows.map(row => ({ tag: String(row.tag), count: Number(row.count) }));
  }

  materializedCount(kinds: string[], folderId?: string | null, containerIdsSql?: string): number {
    const kindSql = kinds.length ? ` AND t.kind IN(${kinds.map(() => '?').join(',')})` : '';
    if (folderId && containerIdsSql) {
      return Number(
        this.query(`SELECT COALESCE(SUM(t.total),0) n FROM node_kind_totals t
      WHERE t.folder_id IN(${containerIdsSql})${kindSql}`).get(folderId, ...kinds)!.n,
      );
    }
    return Number(
      this.query(`SELECT COALESCE(SUM(t.total),0) n FROM node_kind_totals t WHERE 1=1${kindSql}`).get(...kinds)!.n,
    );
  }

  boundedCount(where: string, joins: string, args: unknown[], limit: number): number {
    return Number(
      this.query(`SELECT count(*) n FROM (SELECT 1 FROM nodes n${joins} ${where} LIMIT ?)`).get(
        ...(args as Array<string | number | null>),
        limit + 1,
      )!.n,
    );
  }

  listIds(input: {
    selectExtra: string;
    joins: string;
    where: string;
    orderBy: string;
    hasSeek: boolean;
    args: unknown[];
  }): Array<{ id: string; sortValue?: unknown }> {
    return this.query(
      `SELECT n.id AS id${input.selectExtra}
    FROM nodes n${input.joins} ${input.where}
    ORDER BY ${input.orderBy} LIMIT ?${input.hasSeek ? '' : ' OFFSET ?'}`,
    ).all(...(input.args as Array<string | number | null>)) as Array<{ id: string; sortValue?: unknown }>;
  }

  listRowsByIds(
    blocked: string,
    now: number,
    pageIds: string[],
    fromSql: string,
    stateExpr: string,
    dueExpr: string,
  ): Array<{
    id: string;
    title: string;
    kind: string;
    folderId: string | null;
    folderTitle: string | null;
    deletedAt: string | null;
    reviewReady: number;
    reviewEnabled: number;
    pushEnabled: number;
    state: string;
    dueAt: number | null;
    reps: number;
    createdAt: string;
    updatedAt: string;
  }> {
    return this.query(`SELECT n.id,n.title,n.kind,n.folder_id AS folderId,f.title AS folderTitle,n.deleted_at AS deletedAt,
    (n.kind='cloze' AND n.deleted_at IS NULL) AS reviewReady,COALESCE(r.enabled,0) AS reviewEnabled,COALESCE(s.enabled,0) AS pushEnabled,
    ${stateExpr} AS state,
    (${dueExpr}) AS dueAt,
    CASE WHEN n.kind='cloze' THEN COALESCE(r.reps,0) ELSE COALESCE(s.reps,0) END AS reps,
    n.created_at AS createdAt,n.updated_at AS updatedAt ${fromSql}
    WHERE n.id IN(SELECT value FROM json_each(?))`).all(now, blocked, JSON.stringify(pageIds)) as Array<{
      id: string;
      title: string;
      kind: string;
      folderId: string | null;
      folderTitle: string | null;
      deletedAt: string | null;
      reviewReady: number;
      reviewEnabled: number;
      pushEnabled: number;
      state: string;
      dueAt: number | null;
      reps: number;
      createdAt: string;
      updatedAt: string;
    }>;
  }

  treeRows(
    state: { sql: string; now: number; blocked: string },
    fromSql: string,
    where: string,
    kindFilter: string,
    args: unknown[],
    limit?: number,
  ): CatalogTreeRow[] {
    const cap = typeof limit === 'number' && limit > 0 ? Math.floor(limit) : 20000;
    return this.query(`WITH RECURSIVE hits(id) AS (
      SELECT n.id ${fromSql} ${where}${kindFilter} ORDER BY n.position,n.id LIMIT ?
    ), lineage(id) AS (
      SELECT id FROM hits
      UNION SELECT n.parent_id FROM nodes n JOIN lineage l ON l.id=n.id WHERE n.parent_id IS NOT NULL
    )
    SELECT n.id,n.parent_id AS parentId,n.folder_id AS folderId,n.priority,n.source_id AS sourceId,n.kind,n.title,n.position,
      ${state.sql} AS state,n.deleted_at AS deletedAt,(n.kind='cloze' AND n.deleted_at IS NULL) AS reviewReady,COALESCE(r.enabled,0) AS reviewEnabled,
      COALESCE(s.enabled,0) AS pushEnabled,EXISTS(SELECT 1 FROM hits WHERE hits.id=n.id) AS matched,
      EXISTS(SELECT 1 FROM node_tags ht WHERE ht.node_id=n.id AND ht.tag='hold') AS hold
    FROM lineage l JOIN nodes n ON n.id=l.id
      LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id
    ORDER BY n.position,n.id`).all(
      ...(args as Array<string | number | null>),
      cap,
      state.now,
      state.blocked,
    ) as CatalogTreeRow[];
  }
}
