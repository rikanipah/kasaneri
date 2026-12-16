/** 卡片关系边（memory / related / sibling）的底层增删与连通性查询。 */
import type { Anchor, CardRelationKey, RelationRole } from '../../core/model';
import { recordMemoryEvent, recordRelatedRelation, relatedSlot, hasDirectedRelations } from '../../sync/op-reducers';
import type { Repository } from '../database';

export type MemoryEdge = { parentId: string; childId: string; kind?: 'sibling' };
export type RestorableRelation = CardRelationKey & {
  sourceId?: string;
  anchor?: Anchor | null;
  relatedRole?: RelationRole;
};

export function memoryPathExists(repository: Repository, from: string, to: string): boolean {
  return Boolean(
    repository
      .query(
        `WITH RECURSIVE d(id) AS (
      SELECT ? UNION
      SELECT r.child_id FROM card_relations r JOIN d ON r.parent_id=d.id WHERE r.kind='memory'
    ) SELECT EXISTS(SELECT 1 FROM d WHERE id=?) AS hit`,
      )
      .get(from, to)?.hit,
  );
}

export function memoryEdgesAmong(repository: Repository, ids: Set<string>): MemoryEdge[] {
  const list = [...ids];
  if (!list.length) return [];
  const marks = list.map(() => '?').join(',');
  const edges = repository
    .query(
      `SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations
      WHERE kind IN ('memory','sibling') AND (parent_id IN (${marks}) OR child_id IN (${marks}))
      ORDER BY parent_id,child_id,kind`,
    )
    .all(...list, ...list) as Array<{ parentId: string; childId: string; kind: 'memory' | 'sibling' }>;
  return edges.map(({ parentId, childId, kind }) =>
    kind === 'sibling' ? { parentId, childId, kind } : { parentId, childId },
  );
}

export function deleteRelationEdge(repository: Repository, { parentId, childId, kind }: CardRelationKey): boolean {
  const [a, b] =
    kind === 'memory' || (kind === 'related' && hasDirectedRelations(repository))
      ? [parentId, childId]
      : [parentId, childId].sort();
  const changes = Number(
    repository.query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?').run(a, b, kind).changes,
  );
  if (changes)
    recordMemoryEvent(repository, {
      scope: 'relation',
      a,
      b,
      state: 'off',
      payload: { kind, ...(kind === 'related' && a > b ? { reverseSlot: true } : {}) },
    });
  return changes > 0;
}

export function insertRelationEdge(repository: Repository, { parentId, childId, kind }: CardRelationKey): boolean {
  if (kind === 'memory' && hasDirectedRelations(repository)) {
    const { a, b, role } = relatedSlot(repository, parentId, childId, 'child');
    const changed = repository
      .query(
        "INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES(?,?,'related',?) ON CONFLICT DO NOTHING",
      )
      .run(a, b, role ?? null).changes;
    if (changed) recordRelatedRelation(repository, a, b);
    return !!changed;
  }
  const changes = Number(
    repository
      .query('INSERT INTO card_relations(parent_id,child_id,kind) VALUES (?,?,?) ON CONFLICT DO NOTHING')
      .run(parentId, childId, kind).changes,
  );
  if (changes)
    recordMemoryEvent(repository, { scope: 'relation', a: parentId, b: childId, state: 'on', payload: { kind } });
  return changes > 0;
}
