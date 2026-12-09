/** Worker 关系与先修动作处理器：记忆树查询、先修批量更新与关系撤销恢复。 */
import { t } from '../core/i18n';
import type { Repository } from '../data/database';
import type { CardRelations } from '../data/card-relations';
import type { StudyService } from '../study/study';
import {
  invalidStudyRequest,
  readMemoryChild,
  readMemoryDrop,
  readMemoryPrerequisites,
  readMemoryUndo,
  readRelationSelection,
  readRelationUndo,
  relationId,
  type RemovedPrerequisite,
} from '../data/contracts';

export interface RelationWorkerDeps {
  repository: Repository;
  relations: CardRelations;
  study: StudyService;
}

function addPrerequisiteParent(deps: RelationWorkerDeps, parentId: string, childId: string): boolean {
  if (parentId === childId) throw Error(t('请选择另一张检测卡片。'));
  const parent = deps.repository.getNode(parentId),
    child = deps.repository.getNode(childId);
  if (!parent || parent.kind === 'folder' || !child || child.kind === 'folder') throw Error(t('卡片不存在。'));
  deps.relations.addMemoryChild(parentId, childId);
  deps.study.setPrerequisite({ id: childId, prerequisiteId: parentId, mode: 'require', expected: null });
  return true;
}

export function handleMemoryTree(deps: RelationWorkerDeps, payload: any) {
  const { id, branch } = payload ?? {};
  if (branch !== undefined && branch !== 'memory' && branch !== 'related' && branch !== 'prerequisite')
    invalidStudyRequest();
  const cardId = relationId(id),
    snapshot = deps.relations.tree(cardId, branch);
  if (branch === 'prerequisite' && snapshot.prerequisites.length) {
    const statuses = new Map(
      deps.study.prerequisites(cardId).cards.map(card => [card.id, card.mastered && !card.blocked]),
    );
    for (const row of snapshot.rows) {
      if (row.role === 'child') row.prerequisiteMastered = statuses.get(row.id);
    }
  }
  return snapshot;
}

export function handleAddMemoryChild(deps: RelationWorkerDeps, payload: any) {
  const input = readMemoryChild(payload);
  const result =
    input.requireParentPrerequisite === true
      ? deps.repository.transaction(() => addPrerequisiteParent(deps, input.id, input.targetId))
      : deps.relations.addMemoryChild(input.id, input.targetId, input.requirePrerequisite === true);
  if (result) deps.study.invalidate();
  return result;
}

export function handleAddMemoryPrerequisites(deps: RelationWorkerDeps, payload: any) {
  const { id, targetIds, role } = readMemoryPrerequisites(payload);
  const result = deps.repository.transaction(() => {
    let changed = false;
    for (const targetId of targetIds) {
      const added = deps.relations.addPrerequisite(id, targetId, role);
      changed = added || changed;
    }
    return changed;
  });
  if (result) deps.study.invalidate();
  return result;
}

export function handleRelateMemoryCards(deps: RelationWorkerDeps, payload: any) {
  const input = readMemoryDrop(payload);
  const changes = deps.repository.transaction(() =>
    input.ids.flatMap(id => {
      if (id === input.targetId) return [];
      if (input.add) {
        const edge = deps.relations.addMemoryRelation(input.targetId, id, input.zone);
        return edge ? [{ before: [], after: [edge] }] : [];
      }
      const move =
        input.zone === 'sibling'
          ? deps.relations.dropMemorySibling(id, input.targetId, input.parentId)
          : input.zone === 'child'
            ? deps.relations.dropMemoryChild(id, input.targetId)
            : deps.relations.dropMemoryParent(id, input.targetId);
      return move.changed ? [{ before: move.before, after: move.after }] : [];
    }),
  );
  if (changes.length) deps.study.invalidate();
  return changes;
}

export function handleRestoreMemoryEdges(deps: RelationWorkerDeps, payload: any) {
  const changes = readMemoryUndo(payload);
  const result = deps.repository.transaction(() => {
    let restored = false;
    for (const { before, after } of changes.reverse())
      restored = deps.relations.restoreMemoryEdges(before, after) || restored;
    return restored;
  });
  if (result) deps.study.invalidate();
  return result;
}

export function handleRemoveCurrentCardRelations(deps: RelationWorkerDeps, payload: any) {
  const ids = readRelationSelection(payload);
  const result = deps.repository.transaction(() => {
    const selected = JSON.stringify(ids);
    const prerequisites = deps.repository
      .query(`SELECT o.dependent_id AS id,o.prerequisite_id AS prerequisiteId
      FROM card_dependency_overrides o JOIN nodes d ON d.id=o.dependent_id JOIN nodes p ON p.id=o.prerequisite_id
      WHERE o.mode='require' AND d.deleted_at IS NULL AND p.deleted_at IS NULL AND
      (o.dependent_id IN (SELECT value FROM json_each(?)) OR o.prerequisite_id IN (SELECT value FROM json_each(?)))`)
      .all(selected, selected) as RemovedPrerequisite[];
    for (const edge of prerequisites) deps.study.setPrerequisite({ ...edge, mode: 'ignore', expected: 'require' });
    const removed = ids.flatMap(id => deps.relations.removeCurrent(id).removed);
    return { removed, promoted: [], prerequisites };
  });
  deps.study.invalidate();
  return result;
}

export function handleRestoreCardRelations(deps: RelationWorkerDeps, payload: any) {
  const { removed, promoted, prerequisites } = readRelationUndo(payload);
  const result = deps.repository.transaction(() => {
    const restored = deps.relations.restore(removed, promoted);
    for (const edge of prerequisites ?? [])
      deps.study.setPrerequisite({ ...edge, mode: 'require', expected: 'ignore' });
    return restored || !!prerequisites?.length;
  });
  if (result) deps.study.invalidate();
  return result;
}
