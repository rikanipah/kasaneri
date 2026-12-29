/**
 * 浏览卡片的查询入口：校验参数 → 拼 WHERE（where.ts）→ 取总数与行（query.ts）。
 * 界面只跟这个类打交道，不直接拼 SQL。
 */
import { t } from '../core/i18n';
import { isReviewDeckId, isSystemFolderId } from '../core/model';
import type { CatalogCursor, CatalogPage, CatalogQuery, CatalogStatus, NodeKind } from '../core/model';
import type { Material } from '../core/model';
import {
  boundedCount,
  listRows,
  materializedCount,
  type CatalogReader,
  type CatalogSort,
  type CountPlan,
} from './query';
import { buildWhere, stateExpr, from, SORT_KEYS, STATUS_VALUES } from './where';

interface CatalogAccess
  extends CatalogReader<
    'blockedJson' | 'allTags' | 'treeRows' | 'materializedCount' | 'boundedCount' | 'listIds' | 'listRowsByIds'
  > {
  getSetting(key: 'studySettings'): unknown;
  getNode(id: string): Pick<Material, 'id' | 'parentId'> | null;
  flushFtsDirty(limit: 64): number;
}

export class CardCatalog {
  constructor(
    private readonly repository: CatalogAccess,
    private now: () => number = Date.now,
  ) {}

  private dayStartHour(actual = false): number {
    let hour = actual ? 0 : 4;
    try {
      const stored = this.repository.getSetting('studySettings') as {
        dayStartHour?: unknown;
        actualDayStartHour?: unknown;
      } | null;
      const value = Number(actual ? stored?.actualDayStartHour : stored?.dayStartHour);
      if (Number.isFinite(value) && value >= 0 && value <= 23) hour = Math.round(value);
    } catch {}
    return hour;
  }
  private selection(input: CatalogQuery) {
    const query = String(input.query || '').trim();
    if (query.length > 200) throw Error(t('搜索内容请控制在 200 字以内。'));
    const sort = (input.sort || 'created') as CatalogSort,
      direction = input.direction || 'desc';

    const kinds = [
      ...new Set<NodeKind>([
        ...(Array.isArray(input.kinds) ? input.kinds : []),
        ...(input.kind && input.kind !== 'all' ? [input.kind] : []),
      ]),
    ];
    const statuses = [
      ...new Set<CatalogStatus>([
        ...(Array.isArray(input.statuses) ? input.statuses : []),
        ...(input.status && input.status !== 'all' ? [input.status] : []),
      ]),
    ];
    const tags = Array.isArray(input.tags)
      ? [...new Set(input.tags.filter((tag): tag is string => typeof tag === 'string' && tag.trim().length > 0))]
      : [];
    const tagMode: 'and' | 'or' = input.tagMode === 'or' ? 'or' : 'and';
    if (
      kinds.some(kind => !['topic', 'material', 'cloze'].includes(kind)) ||
      statuses.some(status => !STATUS_VALUES.includes(status))
    )
      throw Error(t('筛选条件无效。'));
    if (!SORT_KEYS.includes(sort) || !['asc', 'desc'].includes(direction)) throw Error(t('排序方式无效。'));

    const limit = Math.max(1, Math.min(10000, Math.floor(Number(input.limit) || 100))),
      offset = Math.max(0, Math.floor(Number(input.offset) || 0));
    if (!Number.isSafeInteger(offset)) throw Error(t('页码无效。'));
    const conflictIds = Array.isArray(input.conflictIds) ? input.conflictIds.filter(id => typeof id === 'string') : [];
    const now = this.now(),
      blocked = this.repository.catalog.blockedJson?.() ?? '[]';
    let { where, args } = buildWhere(
      { now: () => now, blockedJson: () => blocked, dayStartHour: actual => this.dayStartHour(actual) },
      { query, kinds, statuses, tags, tagMode, folderId: input.folderId, conflictIds },
    );
    if (input.nodeIds !== undefined) {
      if (
        !Array.isArray(input.nodeIds) ||
        input.nodeIds.length > 10000 ||
        input.nodeIds.some(id => typeof id !== 'string')
      )
        throw Error(t('筛选条件无效。'));
      where += ' AND n.id IN(SELECT value FROM json_each(?))';
      args.push(JSON.stringify(input.nodeIds));
    }
    if (input.pick) {
      const { sourceId, kind, scope, cardKind } = input.pick;
      if (
        typeof sourceId !== 'string' ||
        !['related', 'memory'].includes(kind) ||
        !['all', 'parent', 'child', 'sibling'].includes(scope) ||
        (cardKind !== undefined && !['topic', 'material', 'cloze'].includes(cardKind))
      )
        throw Error(t('筛选条件无效。'));
      const source = this.repository.getNode(sourceId);
      where += " AND n.deleted_at IS NULL AND n.kind!='folder' AND n.id<>?";
      args.push(sourceId);
      if (cardKind) {
        where += ' AND n.kind=?';
        args.push(cardKind);
      }
      if (!source) where += ' AND 0';
      else if (scope === 'parent') {
        where += ' AND n.id=?';
        args.push(source.parentId ?? '');
      } else if (scope === 'child') {
        where += ' AND n.parent_id=?';
        args.push(source.id);
      } else if (scope === 'sibling') {
        if (source.parentId) {
          where += ' AND n.parent_id=?';
          args.push(source.parentId);
        } else where += ' AND n.parent_id IS NULL';
      }
    }
    return {
      where,
      args,
      now,
      blocked,
      sort,
      direction,
      limit,
      offset,
      cursor: this.cursor(input.cursor),
      countPlan: this.countPlan(input, query, statuses, kinds, tags),
    };
  }

  allTags(): Array<{ tag: string; count: number }> {
    return this.repository.catalog.allTags();
  }

  /** 只有「全部卡片 / 按文件夹子树 / 按卡种」三种朴素过滤能直接读物化汇总表。 */
  private countPlan(
    input: CatalogQuery,
    query: string,
    statuses: CatalogStatus[],
    kinds: NodeKind[],
    tags: string[],
  ): CountPlan | null {
    if (query || statuses.length || tags.length || input.nodeIds !== undefined || input.pick) return null;
    const folderId = input.folderId ? String(input.folderId) : null;
    if (folderId && (isReviewDeckId(folderId) || isSystemFolderId(folderId))) return null;
    return { kinds, folderId };
  }
  /** 只接受上一页原样返回的游标，形状不符一律当作从头读取。 */
  private cursor(input: CatalogQuery['cursor']): CatalogCursor | null {
    if (!input || typeof input !== 'object' || typeof input.id !== 'string') return null;
    const value = input.sortValue;
    if (value !== null && typeof value !== 'string' && typeof value !== 'number') return null;
    return { sortValue: value, id: input.id };
  }
  list(input: CatalogQuery = {}): CatalogPage {
    if (input.query && String(input.query).trim()) this.repository.flushFtsDirty(64);
    const { where, args, sort, direction, limit, offset, cursor, countPlan, now, blocked } = this.selection(input);
    const wantTotal = input.countTotal !== false;
    const { items, nextCursor } = listRows(this.repository, {
      where,
      args,
      sort,
      direction: direction as 'asc' | 'desc',
      limit,
      offset,
      cursor,
      now,
      blocked,
    });
    const page = {
      items,
      offset,
      limit,
      ...(nextCursor ? { nextCursor } : {}),
    };
    if (!wantTotal) return { ...page, total: -1 };
    if (!cursor && offset === 0 && items.length < limit) return { ...page, total: items.length };
    if (countPlan) return { ...page, total: materializedCount(this.repository, countPlan) };
    const counted = boundedCount(this.repository, { where, args });
    return {
      ...page,
      total: counted.total,
      ...(counted.capped ? { totalCapped: true } : {}),
    };
  }

  tree(input: CatalogQuery = {}): import('../core/model').CatalogTreeBranch[] {
    if (input.query && String(input.query).trim()) this.repository.flushFtsDirty(64);
    const { where, args, now, blocked } = this.selection(input);
    const conflictIds =
      input.status === 'conflict' || input.statuses?.includes('conflict') ? input.conflictIds : undefined;
    const kindFilter = conflictIds?.length
      ? " AND (n.kind!='folder' OR n.id IN (SELECT value FROM json_each(?)))"
      : " AND n.kind!='folder'";
    const treeLimit = Math.max(1, Math.min(20000, Math.floor(Number(input.limit) || 20000)));
    const rows = this.repository.catalog.treeRows(
      { sql: stateExpr, now, blocked },
      from,
      where,
      kindFilter,
      [...args, ...(conflictIds?.length ? [JSON.stringify(conflictIds)] : [])],
      treeLimit,
    );
    const all = new Map(rows.map(row => [row.id, row])),
      groups = new Map<string | null, import('../core/model').CatalogTreeNode[]>();
    const matched = new Set(rows.filter(row => row.matched).map(row => row.id));
    for (const row of rows) {
      if (!row.matched) continue;
      let parent = row.parentId;
      const seen = new Set([row.id]);
      while (parent && !matched.has(parent)) {
        if (seen.has(parent)) throw Error(t('目录包含循环关系。'));
        seen.add(parent);
        parent = all.get(parent)?.parentId ?? null;
      }
      if (parent === row.id) throw Error(t('目录包含循环关系。'));
      const { matched: _, ...fields } = row;
      const node = { ...fields, hold: Boolean(row.hold), hasChildren: false };
      let branch = groups.get(parent);
      if (!branch) groups.set(parent, (branch = []));
      branch.push(node);
    }
    for (const nodes of groups.values()) {
      for (const node of nodes) node.hasChildren = groups.has(node.id);

      nodes.sort((a, b) => Number(b.hasChildren) - Number(a.hasChildren));
    }
    return [...groups].map(([parentId, items]) => ({ parentId, items }));
  }
}
