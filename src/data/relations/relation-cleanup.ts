/** 卡片关联的批量清理与恢复辅助函数。 */
import { t } from '../../core/i18n';
import type { Anchor, CardRelationKey, RelationRole } from '../../core/model';
import type { Repository } from '../database';
import {
  recordRelatedRelation,
  hasDirectedRelations,
  relatedRoleForOtherEnd,
  saveRelatedHighlight,
} from '../../sync/op-reducers';
import type { MemoryEdge, RestorableRelation } from './edges';

export interface RelationRestoreHost {
  remove(id: string, edge: CardRelationKey): boolean;
  deleteEdge(edge: CardRelationKey): boolean;
  addMemoryChild(parentId: string, childId: string): boolean;
  restoreMemoryEdges(edges: MemoryEdge[], removed: MemoryEdge[]): boolean;
  addRelated(a: string, b: string, role?: RelationRole): boolean;
}

export function removeCurrentRelations(
  repository: Repository,
  host: RelationRestoreHost,
  id: string,
): { removed: RestorableRelation[]; promoted: CardRelationKey[] } {
  return repository.transaction(() => {
    const edges = repository
      .query(`SELECT parent_id AS parentId,child_id AS childId,kind,source_id AS sourceId,anchor,related_role AS relatedRole
        FROM card_relations WHERE parent_id=? OR child_id=?`)
      .all(id, id) as Array<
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
  repository: Repository,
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
          .query(
            "INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?,?,'related',?,?,?) ON CONFLICT DO NOTHING",
          )
          .run(
            parentId,
            childId,
            sourceId ?? null,
            anchor ? JSON.stringify(anchor) : null,
            relatedRole ?? null,
          ).changes;
        if (inserted) {
          recordRelatedRelation(repository, parentId, childId);
          changed = true;
        }
      } else if (sourceId) {
        const targetId = sourceId === parentId ? childId : parentId;
        const source = repository.getNode(sourceId),
          target = repository.getNode(targetId);
        if (!source || source.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
        const [a, b] = [parentId, childId].sort();
        if (
          !repository
            .query("SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'")
            .get(a, b)
        ) {
          saveRelatedHighlight(
            repository,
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
  repository: Repository,
  host: Pick<RelationRestoreHost, 'deleteEdge'>,
  id: string,
): number {
  return repository.transaction(() => {
    const subtree = (
      repository
        .query(`WITH RECURSIVE branch(id) AS (
          SELECT ?
          UNION SELECT r.child_id FROM card_relations r JOIN branch b ON r.parent_id=b.id WHERE r.kind='memory'
        ) SELECT id FROM branch`)
        .all(id) as Array<{ id: string }>
    ).map(row => String(row.id));
    const payload = JSON.stringify(subtree);
    const edges = repository
      .query(`SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations
        WHERE parent_id IN (SELECT value FROM json_each(?)) OR child_id IN (SELECT value FROM json_each(?))`)
      .all(payload, payload) as CardRelationKey[];
    return edges.filter(edge => host.deleteEdge(edge)).length;
  });
}
