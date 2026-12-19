/** Worker 关系与先修动作处理器：记忆树查询、先修批量更新与关系撤销恢复。 */
import { t } from '../../core/i18n';
import {
  invalidStudyRequest,
  readHighlightMemoryRelation,
  readMemoryChild,
  readMemoryDrop,
  readMemoryPrerequisites,
  readMemoryUndo,
  readRelatedCard,
  readRelationSelection,
  readRelationUndo,
  relationId,
  relationKey,
  validPrerequisiteMode,
  validStudyId,
} from '../../data/contracts';
import { listRequiredPrerequisitesForIds, type CardRelations } from '../../data/relations';
import { asStr, type WorkerHandlers, type WorkerAccess, type WorkerActionHandler } from '../context';

type RelationAccess = {
  cardRelations: { relations: 'list' };
  memoryTree: { relations: 'tree'; study: 'prerequisites' };
  searchRelatedCards: { relations: 'search' };
  searchPrerequisites: { relations: 'search' };
  setPrerequisite: { study: 'setPrerequisite' };
  addRelatedCard: { relations: 'addRelated' };
  addMemoryChild: {
    relations: 'addMemoryChild';
    repository: 'transaction' | 'getNode';
    study: 'invalidate' | 'setPrerequisite';
  };
  addHighlightMemoryRelation: { relations: 'addHighlightMemoryRelation'; study: 'invalidate' };
  addMemoryPrerequisites: { relations: 'addPrerequisite'; repository: 'transaction'; study: 'invalidate' };
  moveMemoryChild: { relations: 'moveMemoryChild'; study: 'invalidate' };
  dropMemoryChild: { relations: 'dropMemoryChild'; study: 'invalidate' };
  dropMemoryParent: { relations: 'dropMemoryParent'; study: 'invalidate' };
  relateMemoryCards: {
    relations: 'addMemoryRelation' | 'dropMemoryChild' | 'dropMemoryParent' | 'dropMemorySibling';
    repository: 'transaction';
    study: 'invalidate';
  };
  restoreMemoryEdges: { relations: 'restoreMemoryEdges'; repository: 'transaction'; study: 'invalidate' };
  memoryEdges: { relations: 'memoryEdges' };
  restoreCardRelations: { relations: 'restore'; repository: 'transaction'; study: 'invalidate' | 'setPrerequisite' };
  removeAllCardRelations: { relations: 'removeAll'; study: 'invalidate' };
  removeCardRelation: { relations: 'remove'; study: 'invalidate' };
};

function addPrerequisiteParent(
  ctx: WorkerAccess<{ repository: 'getNode'; relations: 'addMemoryChild'; study: 'setPrerequisite' }>,
  parentId: string,
  childId: string,
): boolean {
  if (parentId === childId) throw Error(t('请选择另一张检测卡片。'));
  const parent = ctx.repository.getNode(parentId);
  const child = ctx.repository.getNode(childId);
  if (!parent || parent.kind === 'folder' || !child || child.kind === 'folder') throw Error(t('卡片不存在。'));
  ctx.relations.addMemoryChild(parentId, childId);
  ctx.study.setPrerequisite({ id: childId, prerequisiteId: parentId, mode: 'require', expected: null });
  return true;
}

type RemoveCurrentAccess = WorkerAccess<{
  relations: 'removeCurrent';
  repository: 'transaction';
  study: 'invalidate' | 'setPrerequisite';
}> & { readonly repository: Parameters<typeof listRequiredPrerequisitesForIds>[0] };

export const RELATION_HANDLERS: WorkerHandlers<RelationAccess> & {
  removeCurrentCardRelations: WorkerActionHandler<RemoveCurrentAccess>;
} = {
  cardRelations: (ctx, _payload, body) => ctx.relations.list(asStr(body.id)),
  memoryTree: (ctx, payload, body) => {
    const branch = body.branch;
    if (branch !== undefined && branch !== 'memory' && branch !== 'related' && branch !== 'prerequisite')
      invalidStudyRequest();
    const cardId = relationId(payload && typeof payload === 'object' ? body.id : undefined);
    const snapshot = ctx.relations.tree(cardId, branch);
    if (branch === 'prerequisite' && snapshot.prerequisites.length) {
      const statuses = new Map(
        ctx.study.prerequisites(cardId).cards.map(card => [card.id, card.mastered && !card.blocked]),
      );
      for (const row of snapshot.rows) {
        if (row.role === 'child') row.prerequisiteMastered = statuses.get(row.id);
      }
    }
    return snapshot;
  },
  searchRelatedCards: (ctx, _payload, body) =>
    ctx.relations.search(
      asStr(body.id),
      asStr(body.query),
      false,
      body.scope as Parameters<CardRelations['search']>[3],
    ),
  searchPrerequisites: (ctx, _payload, body) => ctx.relations.search(asStr(body.id), asStr(body.query), false),
  setPrerequisite: (ctx, _payload, body) => {
    const { id, prerequisiteId, mode, expected } = body;
    if (
      !validStudyId(id) ||
      !validStudyId(prerequisiteId) ||
      !validPrerequisiteMode(mode) ||
      !validPrerequisiteMode(expected)
    )
      invalidStudyRequest();
    return ctx.study.setPrerequisite({ id, prerequisiteId, mode, expected });
  },
  addRelatedCard: (ctx, payload) => {
    const input = readRelatedCard(payload);
    return ctx.relations.addRelated(input.id, input.targetId, input.relation);
  },
  addMemoryChild: (ctx, payload) => {
    const input = readMemoryChild(payload);
    const result =
      input.requireParentPrerequisite === true
        ? ctx.repository.transaction(() => addPrerequisiteParent(ctx, input.id, input.targetId))
        : ctx.relations.addMemoryChild(input.id, input.targetId, input.requirePrerequisite === true);
    if (result) ctx.study.invalidate();
    return result;
  },
  addHighlightMemoryRelation: (ctx, payload) => {
    const result = ctx.relations.addHighlightMemoryRelation(readHighlightMemoryRelation(payload));
    if (result) ctx.study.invalidate();
    return result;
  },
  addMemoryPrerequisites: (ctx, payload) => {
    const { id, targetIds, role } = readMemoryPrerequisites(payload);
    const result = ctx.repository.transaction(() => {
      let changed = false;
      for (const targetId of targetIds) {
        const added = ctx.relations.addPrerequisite(id, targetId, role);
        changed = added || changed;
      }
      return changed;
    });
    if (result) ctx.study.invalidate();
    return result;
  },
  moveMemoryChild: (ctx, _payload, body) => {
    const moved = ctx.relations.moveMemoryChild(relationId(body.id), relationId(body.parentId));
    if (moved.changed) ctx.study.invalidate();
    return moved;
  },
  dropMemoryChild: (ctx, _payload, body) => {
    const result = ctx.relations.dropMemoryChild(relationId(body.draggedId), relationId(body.targetId));
    ctx.study.invalidate();
    return result;
  },
  dropMemoryParent: (ctx, _payload, body) => {
    const result = ctx.relations.dropMemoryParent(relationId(body.draggedId), relationId(body.targetId));
    ctx.study.invalidate();
    return result;
  },
  relateMemoryCards: (ctx, payload) => {
    const input = readMemoryDrop(payload);
    const changes = ctx.repository.transaction(() =>
      input.ids.flatMap(id => {
        if (id === input.targetId) return [];
        if (input.add) {
          const edge = ctx.relations.addMemoryRelation(input.targetId, id, input.zone);
          return edge ? [{ before: [], after: [edge] }] : [];
        }
        const move =
          input.zone === 'sibling'
            ? ctx.relations.dropMemorySibling(id, input.targetId, input.parentId)
            : input.zone === 'child'
              ? ctx.relations.dropMemoryChild(id, input.targetId)
              : ctx.relations.dropMemoryParent(id, input.targetId);
        return move.changed ? [{ before: move.before, after: move.after }] : [];
      }),
    );
    if (changes.length) ctx.study.invalidate();
    return changes;
  },
  restoreMemoryEdges: (ctx, payload) => {
    const changes = readMemoryUndo(payload);
    const result = ctx.repository.transaction(() => {
      let restored = false;
      for (const { before, after } of changes.reverse())
        restored = ctx.relations.restoreMemoryEdges(before, after) || restored;
      return restored;
    });
    if (result) ctx.study.invalidate();
    return result;
  },
  memoryEdges: (ctx, _payload, body) =>
    ctx.relations.memoryEdges(Array.isArray(body.ids) ? (body.ids as string[]) : []),
  removeCurrentCardRelations: (ctx, payload) => {
    const ids = readRelationSelection(payload);
    const result = ctx.repository.transaction(() => {
      const prerequisites = listRequiredPrerequisitesForIds(ctx.repository, ids);
      for (const edge of prerequisites) ctx.study.setPrerequisite({ ...edge, mode: 'ignore', expected: 'require' });
      const removed = ids.flatMap(id => ctx.relations.removeCurrent(id).removed);
      return { removed, promoted: [], prerequisites };
    });
    ctx.study.invalidate();
    return result;
  },
  restoreCardRelations: (ctx, payload) => {
    const { removed, promoted, prerequisites } = readRelationUndo(payload);
    const result = ctx.repository.transaction(() => {
      const restored = ctx.relations.restore(removed, promoted);
      for (const edge of prerequisites ?? [])
        ctx.study.setPrerequisite({ ...edge, mode: 'require', expected: 'ignore' });
      return restored || !!prerequisites?.length;
    });
    if (result) ctx.study.invalidate();
    return result;
  },
  removeAllCardRelations: (ctx, _payload, body) => {
    const result = ctx.relations.removeAll(relationId(body.id));
    if (result) ctx.study.invalidate();
    return result;
  },
  removeCardRelation: (ctx, _payload, body) => {
    const edge = relationKey(body.relation);
    const result = ctx.relations.remove(relationId(body.id), edge);
    if (result && edge.kind === 'memory') ctx.study.invalidate();
    return result;
  },
};
