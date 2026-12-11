/** 根据已解析筛选条件查询浏览列表、排序和数量。 */
import type { CatalogCursor, CatalogRow } from '../core/model';
import type { Repository } from '../data/database';
import { containerIds, from, due, stateExpr } from './where';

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

/** 只连接条件与排序真正引用的关联表，避免全表物化。 */
function joinsFor(sql: string): string {
  return `${
    /\bf\./.test(sql) ? ' LEFT JOIN nodes f ON f.id=n.folder_id' : ''
  }${/\br\./.test(sql) ? ' LEFT JOIN review_cards r ON r.node_id=n.id' : ''}${
    /\bs\./.test(sql) ? ' LEFT JOIN reading_state s ON s.node_id=n.id' : ''
  }`;
}

export interface CountPlan {
  kinds: string[];
  folderId?: string | null;
}

/** 仅按文件夹子树与卡种过滤时的精确总数，只扫数百到数千行的物化汇总表。 */
export function materializedCount(repository: Repository, plan: CountPlan): number {
  const kinds = plan.kinds;
  const kindSql = kinds.length ? ` AND t.kind IN(${kinds.map(() => '?').join(',')})` : '';
  if (plan.folderId) {
    return Number(
      repository
        .query(`SELECT COALESCE(SUM(t.total),0) n FROM node_kind_totals t
      WHERE t.folder_id IN(${containerIds('nodes', 'id')})${kindSql}`)
        .get(plan.folderId, ...kinds)!.n,
    );
  }
  return Number(
    repository.query(`SELECT COALESCE(SUM(t.total),0) n FROM node_kind_totals t WHERE 1=1${kindSql}`).get(...kinds)!.n,
  );
}

/** 复杂筛选条件的计数上限：达到上限即按封顶值快返，不再扫完整结果集。 */
export function boundedCount(
  repository: Repository,
  query: Pick<ListQuery, 'where' | 'args'>,
  limit = 10000,
): { total: number; capped: boolean } {
  const total = Number(
    repository
      .query(`SELECT count(*) n FROM (SELECT 1 FROM nodes n${joinsFor(query.where)} ${query.where} LIMIT ?)`)
      .get(...query.args, limit + 1)!.n,
  );
  return total > limit ? { total: limit, capped: true } : { total, capped: false };
}

/** 排序键能否直接走索引续读（需单调、可用单个参数比较）。 */
const KEY_SET_COLUMNS: Partial<Record<CatalogSort, string>> = {
  created: 'n.position',
  updated: 'n.updated_at',
  due: `(${due})`,
  reps: `CASE WHEN n.kind='cloze' THEN COALESCE(r.reps,0) ELSE COALESCE(s.reps,0) END`,
};

const keysetOf = (sort: CatalogSort): string | null => KEY_SET_COLUMNS[sort] ?? null;

/** 由上一页末行构造严格的续读条件，`OFFSET` 恒为 0。 */
function seekOf(
  expr: string,
  sort: CatalogSort,
  direction: string,
  cursor: CatalogCursor,
): { sql: string; args: any[] } {
  const op = direction === 'ASC' ? '>' : '<';
  // 排序键为空的整段始终排在末尾，续读时要整体带上，否则会漏掉这一批。
  if (sort === 'due' && cursor.sortValue === null)
    return { sql: `((${expr}) IS NULL AND n.id ${op} ?)`, args: [cursor.id] };
  const nulls = sort === 'due' ? ` OR (${expr}) IS NULL` : '';
  const value = cursor.sortValue;
  return {
    sql: `(((${expr}) ${op} ?) OR ((${expr}) = ? AND n.id ${op} ?)${nulls})`,
    args: [value, value, cursor.id],
  };
}

export function listRows(
  repository: Repository,
  query: ListQuery & { cursor?: CatalogCursor | null },
): { items: CatalogRow[]; nextCursor: CatalogCursor | null } {
  const direction = query.direction.toUpperCase(),
    now = query.now ?? Date.now();
  const sortSql = orderOf(query.sort);
  const keyset = keysetOf(query.sort);
  const withState = query.sort === 'state';
  const seek = keyset && query.cursor ? seekOf(keyset, query.sort, direction, query.cursor) : null;
  const scope = `${query.where} ${sortSql}${keyset ?? ''}${withState ? ` ${stateExpr}` : ''}`;
  const joins = joinsFor(scope);
  const leading = withState ? [now, ...query.args] : query.args;
  const where = seek ? `${query.where} AND ${seek.sql}` : query.where;
  const tail = seek ? [query.limit] : [query.limit, query.offset];
  const ids = repository
    .query(`SELECT n.id AS id${keyset ? `,${keyset} AS sortValue` : ''}${withState ? `,${stateExpr} AS state` : ''}
    FROM nodes n${joins} ${where}
    ORDER BY ${query.sort === 'due' ? `(${due}) IS NULL,` : ''}${sortSql} ${direction},n.id ${direction} LIMIT ?${
      seek ? '' : ' OFFSET ?'
    }`)
    .all(...leading, ...(seek ? seek.args : []), ...tail) as Array<{ id: string; sortValue?: unknown }>;
  if (!ids.length) return { items: [], nextCursor: null };
  const pageIds = ids.map(row => String(row.id));
  const rows = repository
    .query(`SELECT n.id,n.title,n.kind,n.folder_id AS folderId,f.title AS folderTitle,n.deleted_at AS deletedAt,
    n.study_ready AS reviewReady,COALESCE(r.enabled,0) AS reviewEnabled,COALESCE(s.enabled,0) AS pushEnabled,
    ${stateExpr} AS state,
    CASE WHEN n.study_ready=1 THEN (${due}) ELSE NULL END AS dueAt,
    CASE WHEN n.kind='cloze' THEN COALESCE(r.reps,0) ELSE COALESCE(s.reps,0) END AS reps,
    n.created_at AS createdAt,n.updated_at AS updatedAt ${from}
    WHERE n.id IN(SELECT value FROM json_each(?))`)
    .all(now, JSON.stringify(pageIds)) as Array<Record<string, unknown>>;
  const byId = new Map(rows.map(row => [String(row.id), row as unknown as CatalogRow]));
  const items: CatalogRow[] = [];
  for (const id of pageIds) {
    const row = byId.get(id);
    if (row) items.push(row);
  }
  const last = ids.at(-1);
  const nextCursor: CatalogCursor | null =
    keyset && ids.length >= query.limit && last
      ? {
          sortValue: typeof last.sortValue === 'string' || typeof last.sortValue === 'number' ? last.sortValue : null,
          id: String(last.id),
        }
      : null;
  return { items, nextCursor };
}
