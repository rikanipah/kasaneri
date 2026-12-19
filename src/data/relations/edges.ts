/** 卡片关系边（memory / related / sibling）的底层增删与连通性查询。 */
import type { Anchor, CardRelationKey, RelationRole } from '../../core/model';
import type { relatedSlot } from '../../sync/op-reducers';
import type { Repository } from '../database';

export type MemoryEdge = { parentId: string; childId: string; kind?: 'sibling' };
export type RestorableRelation = CardRelationKey & {
  sourceId?: string;
  anchor?: Anchor | null;
  relatedRole?: RelationRole;
};

const pathSql = `WITH RECURSIVE d(id) AS (
      SELECT ? UNION
      SELECT r.child_id FROM card_relations r JOIN d ON r.parent_id=d.id WHERE r.kind='memory'
    ) SELECT EXISTS(SELECT 1 FROM d WHERE id=?) AS hit`;
type PathReader = { query(sql: typeof pathSql): Pick<ReturnType<Repository['query']>, 'get'> };

export function memoryPathExists(repository: PathReader, from: string, to: string): boolean {
  return Boolean(repository.query(pathSql).get(from, to)?.hit);
}

export function bindMemoryEdges(repository: Pick<Repository, 'query'>) {
  return (list: string[]) => {
    const marks = list.map(() => '?').join(',');
    return repository
      .query(
        `SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations
      WHERE kind IN ('memory','sibling') AND (parent_id IN (${marks}) OR child_id IN (${marks}))
      ORDER BY parent_id,child_id,kind`,
      )
      .all(...list, ...list) as Array<{ parentId: string; childId: string; kind: 'memory' | 'sibling' }>;
  };
}

export function memoryEdgesAmong(read: ReturnType<typeof bindMemoryEdges>, ids: Set<string>): MemoryEdge[] {
  const list = [...ids];
  if (!list.length) return [];
  const edges = read(list);
  return edges.map(({ parentId, childId, kind }) =>
    kind === 'sibling' ? { parentId, childId, kind } : { parentId, childId },
  );
}

const removeEdge = 'DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?';
const insertRelated =
  "INSERT INTO card_relations(parent_id,child_id,kind,related_role) VALUES(?,?,'related',?) ON CONFLICT DO NOTHING";
const insertEdge = 'INSERT INTO card_relations(parent_id,child_id,kind) VALUES (?,?,?) ON CONFLICT DO NOTHING';
type Write = Pick<ReturnType<Repository['query']>, 'run'>;
type EdgeChange = (a: string, b: string, kind: CardRelationKey['kind']) => void;
type EdgeDeletion = {
  query(sql: typeof removeEdge): Write;
  directed(): boolean;
  removed: EdgeChange;
};
type EdgeInsertion = {
  query(sql: typeof insertEdge | typeof insertRelated): Write;
  directed(): boolean;
  childSlot(parentId: string, childId: string): ReturnType<typeof relatedSlot>;
  related(a: string, b: string): void;
  added: EdgeChange;
};

export function deleteRelationEdge(repository: EdgeDeletion, { parentId, childId, kind }: CardRelationKey): boolean {
  const [a, b] =
    kind === 'memory' || (kind === 'related' && repository.directed())
      ? [parentId, childId]
      : [parentId, childId].sort();
  const changes = Number(repository.query(removeEdge).run(a, b, kind).changes);
  if (changes) repository.removed(a, b, kind);
  return changes > 0;
}

export function insertRelationEdge(repository: EdgeInsertion, { parentId, childId, kind }: CardRelationKey): boolean {
  if (kind === 'memory' && repository.directed()) {
    const { a, b, role } = repository.childSlot(parentId, childId);
    const changed = repository.query(insertRelated).run(a, b, role ?? null).changes;
    if (changed) repository.related(a, b);
    return !!changed;
  }
  const changes = Number(repository.query(insertEdge).run(parentId, childId, kind).changes);
  if (changes) repository.added(parentId, childId, kind);
  return changes > 0;
}
