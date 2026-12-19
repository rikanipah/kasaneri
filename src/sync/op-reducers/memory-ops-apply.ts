/** 关系、先修与分区容器同步事件的应用规约与校验辅助。 */
import { t } from '../../core/i18n';
import type { Anchor } from '../../core/model';
import type { SyncOp } from './engine';
import {
  deleteDependencyOverride,
  deleteRelatedRelation,
  hasParentNode,
  hasDirectedRelations,
  projectLegacyRelation,
  reserveRelatedSlot,
  applyTemporaryRemoval,
  reconcileConvertedSlot,
  insertDependencyOverride,
  insertMemoryEvent,
  insertMemoryRelation,
  isMemoryRelationCycle,
  isRetiredMemoryEvent,
  readDependencyOverride,
  readDeletedEndpoint,
  readLatestMemoryEvent,
  readLatestRelationMemoryEvent,
  rememberDiscardedMemoryEvent,
  writeRelatedRelation,
} from '../store';
import {
  isCardParentScope,
  isZoneContainer,
  isZoneScope,
  membershipPayload,
  parse,
  projectSystemChange,
  type systemCardProjection,
  recordMemoryEvent,
  relationKind,
  writeZoneCardParent,
  writeZoneContainer,
  writeZoneMembership,
  zoneTables,
  type MemoryDb,
  type MemoryEdge,
  type MemoryRow,
} from './memory-ops';

export function applyMemoryOp(
  repository: MemoryDb & { transaction<T>(callback: () => T): T },
  op: SyncOp,
  onZoneApplied?: () => void,
  batch?: ReturnType<typeof systemCardProjection>,
): 'applied' | 'skipped' | 'deferred' {
  if (isRetiredMemoryEvent(repository, op.id)) return 'skipped';
  let edge: MemoryEdge;
  try {
    const data = JSON.parse(op.afterState);
    edge = parse(data);
    if (edge.scope === 'relation' || edge.scope === 'prerequisite') {
      if (op.nodeId !== data.a || !validEdgePayload(edge, data.payload)) return 'skipped';
    }
  } catch {
    return 'skipped';
  }
  const at = Math.max(0, Math.floor(Number(op.reviewedAt) || 0));
  if (!Number.isSafeInteger(at) || !at) return 'skipped';
  if (isCardParentScope(edge.scope)) {
    if (op.nodeId !== edge.a) return 'skipped';
    const result = repository.transaction(() => {
      const known = readLatestMemoryEvent(repository, edge.scope, edge.a);
      if (known && (at < known.updated_at || (at === known.updated_at && op.id <= known.event_id))) {
        storeReceivedMemoryEvent(repository, op, edge, at);
        return 'skipped';
      }
      if (edge.state === 'on') {
        const deleted = readDeletedEndpoint(repository, edge.a, edge.b);
        if (deleted) {
          rememberDiscardedMemoryEvent(repository, op.id, String(deleted.node_id));
          return 'skipped';
        }
      }
      if (!writeZoneCardParent(repository, edge, at)) return hasParentNode(repository, edge.b) ? 'skipped' : 'deferred';
      storeReceivedMemoryEvent(repository, op, edge, at);
      projectSystemChange(repository, edge, batch);
      return 'applied';
    });
    if (result === 'applied') onZoneApplied?.();
    return result;
  }
  if (isZoneScope(edge.scope)) {
    const scope = edge.scope;
    try {
      const applied = repository.transaction(() => {
        const known = readLatestMemoryEvent(repository, scope, edge.a, edge.b) as
          | Pick<MemoryRow, 'updated_at' | 'event_id'>
          | undefined;
        const inserted = storeReceivedMemoryEvent(repository, op, edge, at);
        if (known && (at < known.updated_at || (at === known.updated_at && op.id <= known.event_id))) {
          if (inserted && scope === 'system_folder' && projectSystemChange(repository, edge, batch)) onZoneApplied?.();
          return false;
        }
        if (isZoneContainer(scope)) writeZoneContainer(repository, { ...edge, scope }, at, batch);
        else {
          const tables = zoneTables(scope);
          writeZoneMembership(repository, tables, edge.a, membershipPayload(tables, edge.payload)!, at);
          if (scope === 'system_card') projectSystemChange(repository, edge, batch);
        }
        return true;
      });
      if (!applied) return 'skipped';
      onZoneApplied?.();
      return 'applied';
    } catch (error) {
      if (scope === 'system_folder' || scope === 'system_card') throw error;
      return 'skipped';
    }
  }
  const known = readLatestRelationMemoryEvent(
    repository,
    edge.scope,
    edge.a,
    edge.b,
    edge.scope === 'relation' ? relationKind(edge.payload) : null,
  ) as Pick<MemoryRow, 'updated_at' | 'event_id'> | undefined;
  const stale = known && (at < known.updated_at || (at === known.updated_at && op.id <= known.event_id));
  if (!stale && edge.state === 'on') {
    const deleted = readDeletedEndpoint(repository, edge.a, edge.b);
    if (deleted) {
      rememberDiscardedMemoryEvent(repository, op.id, String(deleted.node_id));
      return 'skipped';
    }
    // 正文失败时流式游标仍可前进。只等缺失的端点，绝不能把无效数据或写库失败当作正文未达。
    if (!hasParentNode(repository, edge.a) || !hasParentNode(repository, edge.b)) return 'deferred';
  }
  const role = edge.payload.role;
  if (
    op.id.startsWith('memory:v48:') &&
    edge.scope === 'relation' &&
    edge.a < edge.b &&
    edge.payload.kind === 'related' &&
    (role === 'parent' || role === 'child') &&
    hasDirectedRelations(repository)
  ) {
    return repository.transaction(() => {
      if (!storeReceivedMemoryEvent(repository, op, edge, at)) return 'skipped';
      const available = reconcileConvertedSlot(repository, edge.a, edge.b, role, at);
      if (stale || (edge.state === 'on' && !available)) return 'skipped';
      writeRelation(repository, edge);
      return 'applied';
    });
  }
  if (stale) {
    storeReceivedMemoryEvent(repository, op, edge, at);
    return 'skipped';
  }
  if (edge.scope === 'relation' && relationKind(edge.payload) === 'memory' && hasDirectedRelations(repository)) {
    if (edge.payload.kind !== undefined && edge.payload.kind !== 'memory') return 'skipped';
    return repository.transaction(() => {
      if (!storeReceivedMemoryEvent(repository, op, edge, at)) return 'skipped';
      projectLegacyRelation(repository, edge.a, edge.b, edge.state === 'on', at, op.id);
      return 'applied';
    });
  }
  if (
    edge.scope === 'relation' &&
    edge.a > edge.b &&
    edge.state === 'off' &&
    edge.payload.kind === 'related' &&
    edge.payload.reverseSlot &&
    hasDirectedRelations(repository)
  ) {
    return repository.transaction(() => {
      if (!storeReceivedMemoryEvent(repository, op, edge, at)) return 'skipped';
      writeRelation(repository, edge);
      applyTemporaryRemoval(repository, edge.b, edge.a);
      return 'applied';
    });
  }
  try {
    if (edge.scope === 'relation') repository.transaction(() => writeRelation(repository, edge));
    else writePrerequisite(repository, edge);
  } catch {
    return 'skipped';
  }
  storeReceivedMemoryEvent(repository, op, edge, at);
  return 'applied';
}

function validEdgePayload(edge: MemoryEdge, raw: unknown): boolean {
  if (raw !== undefined && (!raw || typeof raw !== 'object' || Array.isArray(raw))) return false;
  const p = edge.payload;
  if (edge.scope === 'prerequisite') {
    if (p.mode !== undefined && p.mode !== 'require' && p.mode !== 'ignore') return false;
    if (p.origin !== undefined && p.origin !== 'tree' && p.origin !== 'manual') return false;
    return [p.dependentAnchor, p.prerequisiteAnchor].every(a => a == null || validRelatedAnchor(a, 'prerequisite'));
  }
  if (p.kind !== 'related') return p.kind === undefined || p.kind === 'memory' || p.kind === 'sibling';
  if (p.reverseSlot !== undefined && typeof p.reverseSlot !== 'boolean') return false;
  if (p.role != null && p.role !== 'parent' && p.role !== 'child' && p.role !== 'sibling') return false;
  return (
    !('anchor' in p) ||
    ((p.sourceId === edge.a || p.sourceId === edge.b) && (p.anchor === null || validRelatedAnchor(p.anchor)))
  );
}

function storeReceivedMemoryEvent(repository: MemoryDb, op: SyncOp, edge: MemoryEdge, at: number): boolean {
  return insertMemoryEvent(
    repository,
    op.id,
    edge.scope,
    edge.a,
    edge.b,
    edge.state,
    JSON.stringify(edge.payload),
    at,
    Date.now(),
  );
}
function writeRelation(repository: MemoryDb, edge: MemoryEdge): void {
  const kind = relationKind(edge.payload);
  const { a: parentId, b: childId } = edge;
  if (edge.state === 'off') {
    deleteRelatedRelation(repository, parentId, childId, kind);
    return;
  }
  if (kind === 'related') {
    const { role, sourceId, anchor } = edge.payload;
    const hasAnchor = 'anchor' in edge.payload;
    reserveRelatedSlot(repository, parentId, childId, role);
    writeRelatedRelation(
      repository,
      parentId,
      childId,
      typeof sourceId === 'string' && hasAnchor ? sourceId : null,
      hasAnchor && anchor !== null ? JSON.stringify(anchor) : null,
      (role as string | null) ?? null,
      Number(hasAnchor),
      Number(hasAnchor),
      Number(role !== undefined),
    );
    return;
  }
  if (kind === 'memory') {
    if (isMemoryRelationCycle(repository, childId, parentId)) throw Error(t('同步里的记忆关系无效。'));
  }
  insertMemoryRelation(repository, parentId, childId, kind);
}

export function validRelatedAnchor(value: unknown, highlight: 'related' | 'prerequisite' = 'related'): value is Anchor {
  if (!value || typeof value !== 'object') return false;
  const anchor = value as Anchor;
  return (
    anchor.highlight === highlight &&
    [anchor.quote, anchor.prefix, anchor.suffix].every(text => typeof text === 'string') &&
    (anchor.start === undefined || (Number.isSafeInteger(anchor.start) && anchor.start! >= 0)) &&
    (anchor.stamp === undefined || typeof anchor.stamp === 'string') &&
    (anchor.section === undefined || ['question', 'answer'].includes(anchor.section)) &&
    (anchor.ranges === undefined ||
      (Array.isArray(anchor.ranges) &&
        anchor.ranges.every(
          range =>
            range &&
            Number.isSafeInteger(range.start) &&
            Number.isSafeInteger(range.end) &&
            range.start >= 0 &&
            range.end >= range.start,
        )))
  );
}

export function recordPrerequisiteRelation(repository: MemoryDb, dependentId: string, prerequisiteId: string): void {
  const row = readDependencyOverride(repository, dependentId, prerequisiteId);
  if (!row) return;
  const payload = {
    mode: row.mode,
    origin: row.origin,
    dependentAnchor: row.dependentAnchor ? JSON.parse(String(row.dependentAnchor)) : null,
    prerequisiteAnchor: row.prerequisiteAnchor ? JSON.parse(String(row.prerequisiteAnchor)) : null,
  };
  recordMemoryEvent(repository, { scope: 'prerequisite', a: dependentId, b: prerequisiteId, state: 'on', payload });
}

function writePrerequisite(repository: MemoryDb, edge: MemoryEdge): void {
  if (edge.state === 'off') {
    deleteDependencyOverride(repository, edge.b, edge.a);
    return;
  }
  const mode = edge.payload.mode === 'ignore' ? 'ignore' : 'require';
  const origin = edge.payload.origin === 'tree' ? 'tree' : 'manual';
  const { dependentAnchor, prerequisiteAnchor } = edge.payload;
  insertDependencyOverride(
    repository,
    edge.b,
    edge.a,
    mode,
    origin,
    dependentAnchor ? JSON.stringify(dependentAnchor) : null,
    prerequisiteAnchor ? JSON.stringify(prerequisiteAnchor) : null,
    Number(dependentAnchor !== undefined),
    Number(prerequisiteAnchor !== undefined),
  );
}
