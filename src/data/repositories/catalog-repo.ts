/** 浏览目录仓储：承接卡片分页、游标定位、计数及树形过滤查询。 */
import type { StatementSync } from 'node:sqlite';
import type { CatalogTreeNode } from '../../core/model';

export class CatalogRepository {
  constructor(private readonly query: (sql: string) => StatementSync) {}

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
    now: number,
    pageIds: string[],
    fromSql: string,
    stateExpr: string,
    dueExpr: string,
  ): Array<{ [key: string]: unknown }> {
    return this.query(`SELECT n.id,n.title,n.kind,n.folder_id AS folderId,f.title AS folderTitle,n.deleted_at AS deletedAt,
    n.study_ready AS reviewReady,COALESCE(r.enabled,0) AS reviewEnabled,COALESCE(s.enabled,0) AS pushEnabled,
    ${stateExpr} AS state,
    CASE WHEN n.study_ready=1 THEN (${dueExpr}) ELSE NULL END AS dueAt,
    CASE WHEN n.kind='cloze' THEN COALESCE(r.reps,0) ELSE COALESCE(s.reps,0) END AS reps,
    n.created_at AS createdAt,n.updated_at AS updatedAt ${fromSql}
    WHERE n.id IN(SELECT value FROM json_each(?))`).all(now, JSON.stringify(pageIds)) as Array<{
      [key: string]: unknown;
    }>;
  }

  treeRows(
    fromSql: string,
    where: string,
    kindFilter: string,
    args: unknown[],
  ): Array<CatalogTreeNode & { matched: number }> {
    return this.query(`WITH RECURSIVE hits(id) AS (
      SELECT n.id ${fromSql} ${where}${kindFilter}
    ), lineage(id) AS (
      SELECT id FROM hits
      UNION SELECT n.parent_id FROM nodes n JOIN lineage l ON l.id=n.id WHERE n.parent_id IS NOT NULL
    )
    SELECT n.id,n.parent_id AS parentId,n.folder_id AS folderId,n.priority,n.source_id AS sourceId,n.kind,n.title,n.position,
      n.deleted_at AS deletedAt,n.study_ready AS reviewReady,COALESCE(rc.enabled,0) AS reviewEnabled,
      COALESCE(rs.enabled,0) AS pushEnabled,EXISTS(SELECT 1 FROM hits WHERE hits.id=n.id) AS matched
    FROM lineage l JOIN nodes n ON n.id=l.id
      LEFT JOIN review_cards rc ON rc.node_id=n.id LEFT JOIN reading_state rs ON rs.node_id=n.id
    ORDER BY n.position,n.id`).all(...(args as Array<string | number | null>)) as unknown as Array<
      CatalogTreeNode & { matched: number }
    >;
  }
}
