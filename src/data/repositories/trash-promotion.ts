/** 解码单项删除时保存的子级提升记录，兼容早期公共父级格式；提升目标由共享 Rust 判定。 */
import { callRustDomain } from '../../core/rust-core';
import type { Repository } from '../database';
import type { NameUndo } from './container-name';

export type PromotedChildren = {
  names?: Record<string, NameUndo>;
  parentId: string | null;
  ids: string[];
  reviewEnabled: number | null;
  readingEnabled: number | null;

  destinations?: ReadonlyMap<string, string | null>;
};
export const promotionKey = (id: string) => 'trashPromotedChildren:' + id;

const PROMOTION_BATCH_LIMIT = 512;

type PromotionTargetChild = { id: string; kind: string; title: string; parentId: string | null; position: number };

type PromotionTargetsPlan = {
  fallback: string | null;
  ensureDefaultFolder: boolean;
  ids: string[];
  destinations: Array<[string, string | null]>;
  renames: Array<{ id: string; rename: NameUndo }>;
  names: Array<[string, NameUndo]>;
};

// 旧版提升记录按子卡编号存普通对象，早期记录只有公共父级。
export function readPromotion(value: unknown): PromotedChildren | null {
  if (!value) return null;
  const row = value as Omit<PromotedChildren, 'destinations'> & { destinations?: unknown };
  const destinations = new Map<string, string | null>();
  if (row.destinations && typeof row.destinations === 'object') {
    for (const [id, target] of Object.entries(row.destinations)) {
      if (target === null || typeof target === 'string') destinations.set(id, target);
    }
  }
  return { ...row, destinations };
}

/** 单批有界读取直接子级与目标层占名，交给共享 Rust 计算提升目标与名称撤销。 */
export function planPromotionTargets(
  repository: Pick<Repository, 'query'>,
  id: string,
  parentId: string | null,
) {
  // 先收齐目标再移动，避免移动时修改正在分页的集合。实际改名由 move 按最新占名执行。
  const query = repository.query(
    'SELECT id,kind,title,parent_id AS parentId,position FROM nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY position,id LIMIT ? OFFSET ?',
  );
  const ids: string[] = [];
  const destinations: PromotionTargetsPlan['destinations'] = [];
  let fallback: string | null = null;
  for (;;) {
    const children = query.all(id, PROMOTION_BATCH_LIMIT, ids.length) as PromotionTargetChild[];
    if (!children.length) break;
    const page = callRustDomain<PromotionTargetsPlan>('planTrashPromotion', {
      targetsOnly: true,
      id,
      parentId,
      children,
      siblingTitles: [],
      maxChildren: PROMOTION_BATCH_LIMIT,
    });
    fallback ??= page.fallback;
    ids.push(...page.ids);
    destinations.push(...page.destinations);
    if (children.length < PROMOTION_BATCH_LIMIT) break;
  }
  return { ids, destinations, fallback };
}

export function promoteTrashChildren(
  repository: Pick<Repository, 'query' | 'ensureDefaultFolder' | 'move' | 'setSetting'>,
  id: string,
  parentId: string | null,
) {
  const plan = planPromotionTargets(repository, id, parentId);
  const fallback = plan.fallback ? repository.ensureDefaultFolder() : null;
  const destinations = new Map<string, string | null>();
  const names: Record<string, NameUndo> = Object.create(null);
  for (const [childId, target] of plan.destinations) destinations.set(childId, target);
  for (const childId of plan.ids) {
    const renamed = repository.move(childId, destinations.get(childId) ?? null, {
      expectedParentId: id,
      removingParent: true,
    });
    if (renamed) names[childId] = renamed;
  }
  const enabled = (table: 'review_cards' | 'reading_state') => {
    const row = repository.query(`SELECT enabled FROM ${table} WHERE node_id=?`).get(id);
    return row ? Number(row.enabled) : null;
  };
  const promotion: PromotedChildren = {
    parentId,
    ids: plan.ids,
    reviewEnabled: enabled('review_cards'),
    readingEnabled: enabled('reading_state'),
    destinations,
    ...(Object.keys(names).length ? { names } : {}),
  };
  repository.setSetting(promotionKey(id), { ...promotion, destinations: Object.fromEntries(destinations) });
  return fallback;
}
