/** 卡片关联的批量清理与恢复辅助函数。 */
import { t } from '../../core/i18n';
import type { Anchor, CardRelationKey, RelationRole } from '../../core/model';
import { hasDirectedRelations, relatedRoleForOtherEnd } from '../../sync/op-reducers';
import type { Repository } from '../database';
import type { MemoryEdge, RestorableRelation } from './edges';

const currentSql = `SELECT parent_id AS parentId,child_id AS childId,kind,source_id AS sourceId,anchor,related_role AS relatedRole
        FROM card_relations WHERE parent_id=? OR child_id=?`;
const restoreSql =
  "INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?,?,'related',?,?,?) ON CONFLICT DO NOTHING";
const relatedSql = "SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'";
const branchSql = `WITH RECURSIVE branch(id) AS (
          SELECT ?
          UNION SELECT r.child_id FROM card_relations r JOIN branch b ON r.parent_id=b.id WHERE r.kind='memory'
        ) SELECT id FROM branch`;
const edgesSql = `SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations
        WHERE parent_id IN (SELECT value FROM json_each(?)) OR child_id IN (SELECT value FROM json_each(?))`;

type Statement = ReturnType<Repository['query']>;
type CleanupReader<SQL extends string> = Pick<Repository, 'transaction'> & {
  query(sql: SQL): Pick<Statement, 'all'>;
};
type RestoreAccess = Pick<Repository, 'transaction' | 'getNode'> &
  Parameters<typeof hasDirectedRelations>[0] & {
    query(sql: typeof restoreSql): Pick<Statement, 'run'>;
    query(sql: typeof relatedSql): Pick<Statement, 'get'>;
  };

export interface RelationRestoreHost {
  record(a: string, b: string): void;
  highlight(sourceId: string, targetId: string, anchor: Anchor | null, role?: RelationRole): void;
  deleteEdge(edge: CardRelationKey): boolean;
  addMemoryChild(parentId: string, childId: string): boolean;
  restoreMemoryEdges(edges: MemoryEdge[], removed: MemoryEdge[]): boolean;
  addRelated(a: string, b: string, role?: RelationRole): boolean;
}

export function removeCurrentRelations(
  repository: CleanupReader<typeof currentSql>,
  host: { remove(id: string, edge: CardRelationKey): boolean },
  id: string,
): { removed: RestorableRelation[]; promoted: CardRelationKey[] } {
  return repository.transaction(() => {
    const edges = repository.query(currentSql).all(id, id) as Array<
      CardRelationKey & { sourceId: string | null; anchor: string | null; relatedRole: RelationRole | null }
    >;
    const removed: RestorableRelation[] = [];
    for (const { sourceId, anchor, relatedRole, ...edge } of edges) {
      const saved: RestorableRelation = {
        ...edge,
        ...(relatedRole ? { relatedRole } : {}),
        ...(sourceId ? { sourceId, anchor: anchor ? (JSON.parse(anchor) as Anchor) : null } : {}),
      };
      if (host.remove(id, edge)) removed.push(saved);
    }
    return { removed, promoted: [] };
  });
}

export function restoreSavedRelations(
  repository: RestoreAccess,
  host: RelationRestoreHost,
  removed: RestorableRelation[],
  promoted: CardRelationKey[],
): boolean {
  return repository.transaction(() => {
    let changed = false;
    for (const edge of promoted) changed = host.deleteEdge(edge) || changed;
    for (const edge of removed) {
      const { parentId, childId, kind, sourceId, anchor, relatedRole } = edge;
      if (kind === 'memory') {
        changed = host.addMemoryChild(parentId, childId) || changed;
      } else if (kind === 'sibling') {
        changed = host.restoreMemoryEdges([{ parentId, childId, kind }], []) || changed;
      } else if (hasDirectedRelations(repository)) {
        const source = repository.getNode(parentId),
          target = repository.getNode(childId);
        if (!source || source.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
        if (sourceId && sourceId !== parentId && sourceId !== childId) throw Error(t('无效的卡片关系。'));
        const inserted = repository
          .query(restoreSql)
          .run(
            parentId,
            childId,
            sourceId ?? null,
            anchor ? JSON.stringify(anchor) : null,
            relatedRole ?? null,
          ).changes;
        if (inserted) {
          host.record(parentId, childId);
          changed = true;
        }
      } else if (sourceId) {
        const targetId = sourceId === parentId ? childId : parentId;
        const source = repository.getNode(sourceId),
          target = repository.getNode(targetId);
        if (!source || source.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
        const [a, b] = [parentId, childId].sort();
        if (!repository.query(relatedSql).get(a, b)) {
          host.highlight(
            sourceId,
            targetId,
            anchor ?? null,
            relatedRole && sourceId !== a ? relatedRoleForOtherEnd(relatedRole) : relatedRole,
          );
          changed = true;
        }
      } else {
        changed = host.addRelated(parentId, childId, relatedRole) || changed;
      }
    }
    return changed;
  });
}

export function removeAllBranchRelations(
  repository: CleanupReader<typeof branchSql | typeof edgesSql>,
  host: Pick<RelationRestoreHost, 'deleteEdge'>,
  id: string,
): number {
  return repository.transaction(() => {
    const subtree = (repository.query(branchSql).all(id) as Array<{ id: string }>).map(row => String(row.id));
    const payload = JSON.stringify(subtree);
    const edges = repository.query(edgesSql).all(payload, payload) as CardRelationKey[];
    return edges.filter(edge => host.deleteEdge(edge)).length;
  });
}
