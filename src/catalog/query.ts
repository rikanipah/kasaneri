/** 根据已解析筛选条件查询浏览列表、排序和数量。 */
import type { CatalogRow } from '../core/model';
import type { Repository } from '../data/database';
import { from, due, stateExpr } from './where';

export type CatalogSort = 'created' | 'updated' | 'title' | 'due' | 'kind' | 'folder' | 'state' | 'reps';

export interface ListQuery {
  where: string;
  args: any[];
  sort: CatalogSort;
  direction: 'asc' | 'desc';
  limit: number;
  offset: number;
  now?: number;
}

const orderOf = (sort: CatalogSort): string =>
  ({
    created: 'n.position',
    updated: 'n.updated_at',
    title: 'n.title COLLATE NOCASE',
    due: `(${due})`,
    kind: `CASE n.kind WHEN 'topic' THEN 0 WHEN 'material' THEN 1 ELSE 2 END`,
    folder: 'f.title COLLATE NOCASE',
    state: 'state',
    reps: `CASE WHEN n.kind='cloze' THEN COALESCE(r.reps,0) ELSE COALESCE(s.reps,0) END`,
  })[sort];

export function countRows(repository: Repository, query: Pick<ListQuery, 'where' | 'args'>): number {
  return Number(repository.query(`SELECT count(*) n ${from} ${query.where}`).get(...query.args)!.n);
}

export function listRows(
  repository: Repository,
  query: ListQuery & { withTotal?: boolean },
): { items: CatalogRow[]; total: number | null } {
  const direction = query.direction.toUpperCase(),
    now = query.now ?? Date.now();
  const totalExpr = query.withTotal ? ',COUNT(*) OVER() AS _totalCount' : '';
  const raw = repository
    .query(`SELECT n.id,n.title,n.kind,n.folder_id AS folderId,f.title AS folderTitle,n.deleted_at AS deletedAt,
    n.study_ready AS reviewReady,COALESCE(r.enabled,0) AS reviewEnabled,COALESCE(s.enabled,0) AS pushEnabled,
    ${stateExpr} AS state,
    CASE WHEN n.study_ready=1 THEN (${due}) ELSE NULL END AS dueAt,
    CASE WHEN n.kind='cloze' THEN COALESCE(r.reps,0) ELSE COALESCE(s.reps,0) END AS reps,
    n.created_at AS createdAt,n.updated_at AS updatedAt${totalExpr} ${from} ${query.where}
    ORDER BY ${query.sort === 'due' ? `(${due}) IS NULL,` : ''}${orderOf(query.sort)} ${direction},n.id ${direction} LIMIT ? OFFSET ?`)
    .all(now, ...query.args, query.limit, query.offset) as Array<Record<string, unknown>>;
  let total: number | null = null;
  if (query.withTotal) {
    if (raw.length > 0) {
      total = Number(raw[0]._totalCount);
      for (const row of raw) delete row._totalCount;
    } else if (query.offset === 0) {
      total = 0;
    }
  }
  return { items: raw as unknown as CatalogRow[], total };
}
