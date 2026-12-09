/** 读写手动关联树、关联与先修关系，并记录关系事件。 */
import { t } from '../core/i18n';
import { parseCardSearch, prefixClauses, escapeLikeText } from '../core/search-filter';
import type {
  Anchor,
  ConvertHighlightInput,
  CardRelation,
  CardRelationCandidate,
  CardRelationKey,
  MemoryBranch,
  RelationRole,
  MemoryTreeLink,
  MemoryTreeSnapshot,
} from '../core/model';
import type { Repository } from './database';
import {
  recordMemoryEvent,
  recordPrerequisiteRelation,
  recordRelatedRelation,
  relatedRoleForOtherEnd,
  saveRelatedHighlight,
} from '../sync/memory-ops';
import { buildRelationTree } from './card-relations-tree';

export type MemoryEdge = { parentId: string; childId: string; kind?: 'sibling' };
export type RestorableRelation = CardRelationKey & {
  sourceId?: string;
  anchor?: Anchor | null;
  relatedRole?: RelationRole;
};

export class CardRelations {
  constructor(private readonly repository: Repository) {}

  list(id: string): CardRelation[] {
    return this.repository
      .query(`
      SELECT r.parent_id AS parentId,r.child_id AS childId,r.kind,other.title
      FROM card_relations r
      JOIN nodes current ON current.id=? AND current.deleted_at IS NULL AND current.kind<>'folder'
      JOIN nodes other ON other.id=CASE WHEN r.parent_id=current.id THEN r.child_id ELSE r.parent_id END
      WHERE (r.parent_id=current.id OR r.child_id=current.id) AND other.deleted_at IS NULL
      ORDER BY other.title COLLATE NOCASE,other.id
    `)
      .all(id) as unknown as CardRelation[];
  }

  tree(id: string, branch?: MemoryBranch): MemoryTreeSnapshot {
    return buildRelationTree(this.repository, id, branch);
  }

  createChild(id: string, title: string, kind?: MemoryTreeLink['kind']) {
    const parent = this.repository.getNode(id);
    if (!parent || parent.kind === 'folder' || !parent.folderId) throw Error(t('卡片或所属文件夹不存在。'));
    if (typeof title !== 'string' || !title.trim()) throw Error(t('名称不能为空。'));

    return this.repository.create({ parentId: id, kind: kind ?? parent.kind, title }, node => {
      this.insert({ parentId: id, childId: node.id, kind: 'memory' });
    });
  }

  addMemoryChild(id: string, targetId: string, requirePrerequisite: boolean | 'parent' = false): boolean {
    if (typeof id !== 'string' || typeof targetId !== 'string' || id === targetId)
      throw Error(t('请选择另一张检测卡片。'));
    return this.repository.transaction(() => {
      const parent = this.repository.getNode(id),
        child = this.repository.getNode(targetId);
      if (!parent || parent.kind === 'folder' || !child || child.kind === 'folder') throw Error(t('卡片不存在。'));

      const existing = this.repository
        .query("SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='memory'")
        .get(id, targetId);
      if (!existing && this.memoryPathExists(targetId, id)) throw Error(t('两张卡片不能互为子卡片，这会形成循环。'));
      const [prerequisiteId, dependentId] = requirePrerequisite === 'parent' ? [id, targetId] : [targetId, id];
      const prerequisiteAdded = !!requirePrerequisite && this.requireMemoryPrerequisite(prerequisiteId, dependentId);
      const added = !existing && this.insert({ parentId: id, childId: targetId, kind: 'memory' });
      return added || prerequisiteAdded;
    });
  }

  addPrerequisite(id: string, targetId: string, role: 'parent' | 'child'): boolean {
    if (id === targetId) throw Error(t('请选择另一张卡片。'));
    const card = this.repository.getNode(id),
      target = this.repository.getNode(targetId);
    if (!card || card.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
    return role === 'child'
      ? this.requireMemoryPrerequisite(targetId, id)
      : this.requireMemoryPrerequisite(id, targetId);
  }

  private requireMemoryPrerequisite(prerequisiteId: string, dependentId: string): boolean {
    const required = this.repository
      .query("SELECT 1 FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=? AND mode='require'")
      .get(prerequisiteId, dependentId);
    if (required) return false;
    const loop = this.repository
      .query(`WITH RECURSIVE edges(prerequisiteId,dependentId) AS (
      SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE mode='require'
    ), descendants(id) AS (
      VALUES (?) UNION SELECT edges.dependentId FROM edges JOIN descendants ON edges.prerequisiteId=descendants.id
    )
    SELECT EXISTS(SELECT 1 FROM descendants WHERE id=?) AS loop`)
      .get(dependentId, prerequisiteId);
    if (loop?.loop) throw Error(t('这条先修关系会形成循环。'));
    this.repository
      .query(`INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin) VALUES(?,?,'require','manual')
      ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode='require',origin='manual'`)
      .run(prerequisiteId, dependentId);
    recordPrerequisiteRelation(this.repository, dependentId, prerequisiteId);
    return true;
  }

  addHighlightMemoryRelation({
    sourceId,
    focusId,
    targetId,
    section,
    kind,
    role,
  }: {
    sourceId: string;
    focusId: string;
    targetId: string;
    section: 'question' | 'answer';
    kind: 'related' | 'prerequisite' | 'memory';
    role: 'parent' | 'sibling' | 'child';
  }): boolean {
    return this.repository.transaction(() => {
      const focus = this.repository.getNode(focusId);
      if (!focus || focus.kind === 'folder') throw Error(t('卡片不存在。'));
      if (focusId === targetId) throw Error(t('请选择另一张卡片。'));
      if (
        !this.repository
          .anchors(sourceId)
          .some(entry => entry.id === targetId && (entry.anchor.section ?? 'question') === section)
      )
        throw Error(t('高亮已变化，请重新选择。'));

      if (kind === 'related') return this.addRelated(focusId, targetId, role);
      if (kind === 'prerequisite') {
        if (role === 'sibling') throw Error(t('无效的卡片关系。'));
        return this.addPrerequisite(focusId, targetId, role);
      }
      return !!this.addMemoryRelation(focusId, targetId, role);
    });
  }

  addMemoryRelation(id: string, targetId: string, role: RelationRole): MemoryEdge | null {
    if (role === 'sibling') {
      if (id === targetId) throw Error(t('请选择另一张卡片。'));
      const card = this.repository.getNode(id),
        target = this.repository.getNode(targetId);
      if (!card || card.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
      if (this.memoryPathExists(id, targetId) || this.memoryPathExists(targetId, id))
        throw Error(t('这两张卡片已有关联树上下级关系。'));
      const [parentId, childId] = [id, targetId].sort();
      const edge = { parentId, childId, kind: 'sibling' } as const;
      return this.insert(edge) ? edge : null;
    }
    const [parentId, childId] = role === 'parent' ? [targetId, id] : [id, targetId];
    return this.addMemoryChild(parentId, childId) ? { parentId, childId } : null;
  }

  moveMemoryChild(childId: string, parentId: string): { changed: boolean; before: MemoryEdge[]; after: MemoryEdge[] } {
    if (typeof childId !== 'string' || typeof parentId !== 'string' || childId === parentId)
      throw Error(t('请选择另一张卡片。'));
    return this.repository.transaction(() => {
      const parent = this.repository.getNode(parentId),
        child = this.repository.getNode(childId);
      if (!parent || parent.kind === 'folder' || !child || child.kind === 'folder') throw Error(t('卡片不存在。'));

      if (this.memoryPathExists(childId, parentId)) throw Error(t('两张卡片不能互为子卡片，这会形成循环。'));
      const stale = this.repository
        .query("SELECT parent_id AS parentId FROM card_relations WHERE child_id=? AND kind='memory'")
        .all(childId) as unknown as Array<{ parentId: string }>;
      const nodes = new Set<string>([childId, parentId]);
      for (const row of stale) nodes.add(row.parentId);
      const before = this.memoryEdgesAmong(nodes);
      let changed = this.clearMemorySiblings(childId);
      for (const row of stale) {
        if (row.parentId === parentId) continue;
        this.repository
          .query("DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind='memory'")
          .run(row.parentId, childId);
        recordMemoryEvent(this.repository, {
          scope: 'relation',
          a: row.parentId,
          b: childId,
          state: 'off',
          payload: { kind: 'memory' },
        });
        changed = true;
      }
      if (!stale.some(row => row.parentId === parentId))
        changed = this.insert({ parentId, childId, kind: 'memory' }) || changed;
      return { changed, before, after: this.memoryEdgesAmong(nodes) };
    });
  }

  dropMemorySibling(
    draggedId: string,
    targetId: string,
    preferredParentId?: string,
  ): { changed: boolean; before: MemoryEdge[]; after: MemoryEdge[] } {
    return this.repository.transaction(() => {
      const dragged = this.repository.getNode(draggedId),
        target = this.repository.getNode(targetId);
      if (!dragged || dragged.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
      if (draggedId === targetId) throw Error(t('请选择另一张卡片。'));
      const parents = (id: string) =>
        this.repository
          .query(`
        SELECT r.parent_id AS id FROM card_relations r JOIN nodes n ON n.id=r.parent_id
        WHERE r.kind='memory' AND r.child_id=? AND n.deleted_at IS NULL AND n.kind<>'folder'
        ORDER BY n.title COLLATE NOCASE,n.id`)
          .all(id)
          .map(row => String(row.id));
      const targetParents = parents(targetId);
      const targetParent =
        preferredParentId && targetParents.includes(preferredParentId) ? preferredParentId : targetParents[0];
      if (targetParent && !this.memoryPathExists(draggedId, targetParent))
        return this.moveMemoryChild(draggedId, targetParent);

      const draggedParent = targetParent ? parents(draggedId)[0] : undefined;
      const ids = new Set([draggedId, targetId]);
      const before = this.memoryEdgesAmong(ids);
      let changed = false;
      if (draggedParent) {
        changed = this.moveMemoryChild(targetId, draggedParent).changed;
      } else {
        const rootId = targetParent ? targetId : draggedId;
        const directParents = this.repository
          .query("SELECT parent_id AS id FROM card_relations WHERE kind='memory' AND child_id=?")
          .all(rootId);
        for (const parent of directParents)
          changed = this.deleteEdge({ parentId: String(parent.id), childId: rootId, kind: 'memory' }) || changed;
        const [parentId, childId] = [draggedId, targetId].sort();
        changed = this.insert({ parentId, childId, kind: 'sibling' }) || changed;
      }
      return { changed, before, after: this.memoryEdgesAmong(ids) };
    });
  }

  private clearMemorySiblings(id: string): boolean {
    const siblings = this.repository
      .query(`
      SELECT parent_id AS parentId,child_id AS childId FROM card_relations
      WHERE kind='sibling' AND (parent_id=? OR child_id=?)`)
      .all(id, id) as unknown as MemoryEdge[];
    let changed = false;
    for (const edge of siblings) changed = this.deleteEdge({ ...edge, kind: 'sibling' }) || changed;
    return changed;
  }

  dropMemoryChild(
    draggedId: string,
    targetId: string,
  ): { swapped: boolean; changed: boolean; before: MemoryEdge[]; after: MemoryEdge[] } {
    if (typeof draggedId !== 'string' || typeof targetId !== 'string' || draggedId === targetId)
      throw Error(t('请选择另一张卡片。'));
    const dragged = this.repository.getNode(draggedId),
      target = this.repository.getNode(targetId);
    if (!dragged || dragged.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
    if (!this.memoryPathExists(draggedId, targetId)) {
      const moved = this.moveMemoryChild(draggedId, targetId);
      return { swapped: false, changed: moved.changed, before: moved.before, after: moved.after };
    }
    return { swapped: true, changed: true, ...this.swapMemoryParentChild(draggedId, targetId) };
  }

  dropMemoryParent(
    draggedId: string,
    targetId: string,
  ): { swapped: boolean; changed: boolean; before: MemoryEdge[]; after: MemoryEdge[] } {
    if (typeof draggedId !== 'string' || typeof targetId !== 'string' || draggedId === targetId)
      throw Error(t('请选择另一张卡片。'));
    const dragged = this.repository.getNode(draggedId),
      target = this.repository.getNode(targetId);
    if (!dragged || dragged.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
    if (!this.memoryPathExists(targetId, draggedId)) {
      const moved = this.moveMemoryChild(targetId, draggedId);
      return { swapped: false, changed: moved.changed, before: moved.before, after: moved.after };
    }
    return { swapped: true, changed: true, ...this.swapMemoryParentChild(targetId, draggedId) };
  }

  private swapMemoryParentChild(parentId: string, childId: string): { before: MemoryEdge[]; after: MemoryEdge[] } {
    return this.repository.transaction(() => {
      const parents = this.repository
        .query("SELECT parent_id AS parentId FROM card_relations WHERE child_id=? AND kind='memory'")
        .all(parentId) as unknown as Array<{ parentId: string }>;
      const children = this.repository
        .query("SELECT child_id AS childId FROM card_relations WHERE parent_id=? AND kind='memory'")
        .all(parentId) as unknown as Array<{ childId: string }>;
      const childParents = this.repository
        .query("SELECT parent_id AS parentId FROM card_relations WHERE child_id=? AND kind='memory'")
        .all(childId) as unknown as Array<{ parentId: string }>;
      const nodes = new Set<string>([parentId, childId]);
      for (const row of parents) nodes.add(row.parentId);
      for (const row of children) nodes.add(row.childId);
      for (const row of childParents) nodes.add(row.parentId);
      const before = this.memoryEdgesAmong(nodes);
      this.clearMemorySiblings(parentId);
      this.clearMemorySiblings(childId);

      for (const row of childParents) this.remove(childId, { parentId: row.parentId, childId, kind: 'memory' });
      for (const parent of parents) this.insert({ parentId: parent.parentId, childId, kind: 'memory' });

      const promoteTo = parents.length ? parents.map(parent => parent.parentId) : [childId];
      for (const row of children) {
        if (row.childId === childId) continue;
        this.remove(parentId, { parentId, childId: row.childId, kind: 'memory' });
        for (const target of promoteTo) this.insert({ parentId: target, childId: row.childId, kind: 'memory' });
      }

      for (const parent of parents)
        this.remove(parentId, { parentId: parent.parentId, childId: parentId, kind: 'memory' });
      if (this.memoryPathExists(parentId, childId)) throw Error(t('两张卡片不能互为子卡片，这会形成循环。'));
      this.insert({ parentId: childId, childId: parentId, kind: 'memory' });
      return { before, after: this.memoryEdgesAmong(nodes) };
    });
  }

  restoreMemoryEdges(before: MemoryEdge[], after: MemoryEdge[]): boolean {
    return this.repository.transaction(() => {
      const key = (edge: MemoryEdge) => JSON.stringify([edge.parentId, edge.childId, edge.kind]);
      const beforeKeys = new Set(before.map(key));
      let changed = false;
      for (const edge of after)
        if (!beforeKeys.has(key(edge)))
          changed = this.remove(edge.parentId, { ...edge, kind: edge.kind ?? 'memory' }) || changed;
      for (const edge of before)
        changed =
          (edge.kind === 'sibling'
            ? this.insert({ ...edge, kind: 'sibling' })
            : this.addMemoryChild(edge.parentId, edge.childId)) || changed;
      return changed;
    });
  }

  memoryEdges(ids: string[]): MemoryEdge[] {
    return this.memoryEdgesAmong(new Set(ids.filter(id => typeof id === 'string')));
  }

  private memoryPathExists(from: string, to: string): boolean {
    return Boolean(
      this.repository
        .query(`WITH RECURSIVE d(id) AS (
      SELECT ? UNION
      SELECT r.child_id FROM card_relations r JOIN d ON r.parent_id=d.id WHERE r.kind='memory'
    ) SELECT EXISTS(SELECT 1 FROM d WHERE id=?) AS hit`)
        .get(from, to)?.hit,
    );
  }

  private memoryEdgesAmong(ids: Set<string>): MemoryEdge[] {
    const list = [...ids];
    if (!list.length) return [];
    const marks = list.map(() => '?').join(',');
    const edges = this.repository
      .query(`SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations
      WHERE kind IN ('memory','sibling') AND (parent_id IN (${marks}) OR child_id IN (${marks}))
      ORDER BY parent_id,child_id,kind`)
      .all(...list, ...list) as unknown as Array<CardRelationKey>;
    return edges.map(({ parentId, childId, kind }) =>
      kind === 'sibling' ? { parentId, childId, kind } : { parentId, childId },
    );
  }

  convertHighlight(input: ConvertHighlightInput): boolean {
    return this.repository.transaction(() => {
      const { sourceId, targetId, relation } = input;
      if (sourceId === targetId || !['parent', 'sibling', 'child'].includes(relation))
        throw Error(t('无效的卡片关系。'));
      const source = this.repository.getNode(sourceId),
        target = this.repository.getNode(targetId);
      if (!source || source.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
      if (source.revision !== input.revision) throw Error(t('来源正文已改变，请重新选择。'));
      const [a, b] = [sourceId, targetId].sort();
      const existing = this.repository
        .query("SELECT source_id,anchor FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'")
        .get(a, b);
      const raw =
        input.directed && existing?.source_id === sourceId
          ? existing.anchor
          : !input.directed && (target.sourceId ?? target.parentId) === sourceId
            ? target.anchor
            : null;
      const anchor = (typeof raw === 'string' ? JSON.parse(raw) : raw) as Anchor | null;
      if (!anchor || (anchor.section ?? 'question') !== input.section) throw Error(t('高亮已变化，请重新选择。'));
      if (!input.directed && existing?.anchor && existing.source_id !== sourceId)
        throw Error(t('两张卡已有反向高亮，请先移除该高亮。'));

      if (input.directed) return this.addRelated(sourceId, targetId, relation);
      saveRelatedHighlight(this.repository, sourceId, targetId, { ...anchor, highlight: 'related' }, relation);
      this.repository
        .query('UPDATE nodes SET anchor=NULL,updated_at=? WHERE id=?')
        .run(new Date().toISOString(), targetId);
      return true;
    });
  }

  addRelated(id: string, targetId: string, role?: RelationRole): boolean {
    if (typeof id !== 'string' || typeof targetId !== 'string' || id === targetId) throw Error(t('请选择另一张卡片。'));
    return this.repository.transaction(() => {
      const card = this.repository.getNode(id),
        target = this.repository.getNode(targetId);
      if (!card || card.kind === 'folder' || !target || target.kind === 'folder') throw Error(t('卡片不存在。'));
      const [parentId, childId] = [id, targetId].sort();
      const canonicalRole = role && id !== parentId ? relatedRoleForOtherEnd(role) : role;
      const changed = this.repository
        .query(`INSERT INTO card_relations(parent_id,child_id,kind,related_role)
        VALUES(?,?,'related',?) ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET related_role=excluded.related_role
        WHERE excluded.related_role IS NOT NULL AND related_role IS NOT excluded.related_role`)
        .run(parentId, childId, canonicalRole ?? null).changes;
      if (changed) recordRelatedRelation(this.repository, parentId, childId);
      return Number(changed) > 0;
    });
  }

  removeCurrent(id: string): { removed: RestorableRelation[]; promoted: CardRelationKey[] } {
    return this.repository.transaction(() => {
      const edges = this.repository
        .query(`SELECT parent_id AS parentId,child_id AS childId,kind,source_id AS sourceId,anchor,related_role AS relatedRole
        FROM card_relations WHERE parent_id=? OR child_id=?`)
        .all(id, id) as unknown as Array<
        CardRelationKey & { sourceId: string | null; anchor: string | null; relatedRole: RelationRole | null }
      >;
      const removed: RestorableRelation[] = [];
      for (const { sourceId, anchor, relatedRole, ...edge } of edges) {
        const saved: RestorableRelation = {
          ...edge,
          ...(relatedRole ? { relatedRole } : {}),
          ...(sourceId ? { sourceId, anchor: anchor ? (JSON.parse(anchor) as Anchor) : null } : {}),
        };
        if (this.remove(id, edge)) removed.push(saved);
      }
      return { removed, promoted: [] };
    });
  }

  restore(removed: RestorableRelation[], promoted: CardRelationKey[]): boolean {
    return this.repository.transaction(() => {
      let changed = false;
      for (const edge of promoted) changed = this.deleteEdge(edge) || changed;
      for (const edge of removed) {
        const { parentId, childId, kind, sourceId, anchor, relatedRole } = edge;
        if (kind === 'memory') {
          changed = this.addMemoryChild(parentId, childId) || changed;
        } else if (kind === 'sibling') {
          changed = this.restoreMemoryEdges([{ parentId, childId, kind }], []) || changed;
        } else if (sourceId) {
          const targetId = sourceId === parentId ? childId : parentId;
          const source = this.repository.getNode(sourceId),
            target = this.repository.getNode(targetId);
          if (!source || source.kind === 'folder' || !target || target.kind === 'folder')
            throw Error(t('卡片不存在。'));
          const [a, b] = [parentId, childId].sort();
          if (
            !this.repository
              .query("SELECT 1 FROM card_relations WHERE parent_id=? AND child_id=? AND kind='related'")
              .get(a, b)
          ) {
            saveRelatedHighlight(
              this.repository,
              sourceId,
              targetId,
              anchor ?? null,
              relatedRole && sourceId !== a ? relatedRoleForOtherEnd(relatedRole) : relatedRole,
            );
            changed = true;
          }
        } else {
          changed = this.addRelated(parentId, childId, relatedRole) || changed;
        }
      }
      return changed;
    });
  }

  removeAll(id: string): number {
    return this.repository.transaction(() => {
      const subtree = (
        this.repository
          .query(`WITH RECURSIVE branch(id) AS (
          SELECT ?
          UNION SELECT r.child_id FROM card_relations r JOIN branch b ON r.parent_id=b.id WHERE r.kind='memory'
        ) SELECT id FROM branch`)
          .all(id) as Array<{ id: string }>
      ).map(row => String(row.id));
      const payload = JSON.stringify(subtree);
      const edges = this.repository
        .query(`SELECT parent_id AS parentId,child_id AS childId,kind FROM card_relations
        WHERE parent_id IN (SELECT value FROM json_each(?)) OR child_id IN (SELECT value FROM json_each(?))`)
        .all(payload, payload) as unknown as CardRelationKey[];
      return edges.filter(edge => this.deleteEdge(edge)).length;
    });
  }

  private deleteEdge({ parentId, childId, kind }: CardRelationKey): boolean {
    const [a, b] = kind === 'memory' ? [parentId, childId] : [parentId, childId].sort();
    const changes = Number(
      this.repository.query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?').run(a, b, kind)
        .changes,
    );
    if (changes) recordMemoryEvent(this.repository, { scope: 'relation', a, b, state: 'off', payload: { kind } });
    return changes > 0;
  }

  remove(id: string, { parentId, childId, kind }: CardRelationKey): boolean {
    if ((id !== parentId && id !== childId) || !['memory', 'related', 'sibling'].includes(kind))
      throw Error(t('无效的卡片关系。'));
    if (kind !== 'memory' && parentId > childId) [parentId, childId] = [childId, parentId];
    return this.repository.transaction(() => {
      const changes = Number(
        this.repository
          .query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?')
          .run(parentId, childId, kind).changes,
      );
      if (changes)
        recordMemoryEvent(this.repository, {
          scope: 'relation',
          a: parentId,
          b: childId,
          state: 'off',
          payload: { kind },
        });
      return changes > 0;
    });
  }

  private insert({ parentId, childId, kind }: CardRelationKey): boolean {
    const changes = Number(
      this.repository
        .query('INSERT INTO card_relations(parent_id,child_id,kind) VALUES (?,?,?) ON CONFLICT DO NOTHING')
        .run(parentId, childId, kind).changes,
    );

    if (changes)
      recordMemoryEvent(this.repository, {
        scope: 'relation',
        a: parentId,
        b: childId,
        state: 'on',
        payload: { kind },
      });
    return changes > 0;
  }

  search(
    id: string,
    query: string,
    onlyTests = false,
    scope: 'all' | 'parent' | 'child' | 'sibling' = 'all',
  ): CardRelationCandidate[] {
    const parsed = parseCardSearch(query);
    const keyword = parsed.text.slice(0, 240).trim().toLowerCase();
    const segments = keyword
      .split('/')
      .map(segment => segment.trim())
      .filter(Boolean);
    let scopeClause = '';
    const scopeArgs: string[] = [];
    if (scope !== 'all') {
      const node = this.repository.getNode(id);
      if (!node) return [];
      if (scope === 'parent') {
        if (!node.parentId) return [];
        scopeClause = ' AND id=?';
        scopeArgs.push(node.parentId);
      } else if (scope === 'child') {
        scopeClause = ' AND parent_id=?';
        scopeArgs.push(id);
      } else {
        const parentId = node.parentId;
        if (parentId) {
          scopeClause = ' AND parent_id=?';
          scopeArgs.push(parentId);
        } else scopeClause = ' AND parent_id IS NULL';
      }
    }
    if (keyword.includes('/') && segments.length) {
      const pathPattern = '%' + segments.map(escapeLikeText).join('% / %') + (keyword.endsWith('/') ? '% / %' : '%');

      const { clauses, args } = prefixClauses(parsed, 'paths');
      const filter = clauses.map(clause => ' AND ' + clause).join('');

      return this.repository
        .query(`
        WITH RECURSIVE paths(id,parent_id,kind,position,path) AS (
          SELECT id,parent_id,kind,position,title FROM nodes WHERE parent_id IS NULL AND deleted_at IS NULL
          UNION ALL
          SELECT n.id,n.parent_id,n.kind,n.position,paths.path||' / '||n.title
          FROM paths JOIN nodes n ON n.parent_id=paths.id AND n.deleted_at IS NULL
        )
        SELECT id,path FROM paths
        WHERE id<>? AND kind<>'folder' AND (NOT ? OR kind='cloze')${filter}${scopeClause} AND lower(path) LIKE ? ESCAPE '\\'
        ORDER BY position DESC,id DESC LIMIT 40
      `)
        .all(id, onlyTests ? 1 : 0, ...args, ...scopeArgs, pathPattern) as unknown as CardRelationCandidate[];
    }

    const { clauses, args } = prefixClauses(parsed, 'nodes');
    const filter = clauses.map(clause => ' AND ' + clause).join('');
    const titleClause = keyword ? ' AND instr(lower(title),?)>0' : '';
    return this.repository
      .query(`
      WITH RECURSIVE candidates AS MATERIALIZED (
        SELECT id,parent_id,title,position FROM nodes
        WHERE deleted_at IS NULL AND kind<>'folder' AND id<>? AND (NOT ? OR kind='cloze')${filter}${scopeClause}${titleClause}
        ORDER BY position DESC,id DESC LIMIT 40
      ), paths(id,parent_id,path) AS (
        SELECT id,parent_id,title FROM candidates
        UNION ALL
        SELECT paths.id,n.parent_id,n.title||' / '||paths.path
        FROM paths JOIN nodes n ON n.id=paths.parent_id AND n.deleted_at IS NULL
      )
      SELECT paths.id,paths.path FROM paths JOIN candidates USING(id)
      WHERE paths.parent_id IS NULL
      ORDER BY candidates.position DESC,candidates.id DESC
    `)
      .all(
        id,
        onlyTests ? 1 : 0,
        ...args,
        ...scopeArgs,
        ...(keyword ? [keyword] : []),
      ) as unknown as CardRelationCandidate[];
  }
}
