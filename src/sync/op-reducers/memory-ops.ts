/** 记录并规约关系、先修与分区容器同步事件。 */
import { createHash } from 'node:crypto';
import { t } from '../../core/i18n';
import {
  DEFAULT_REVIEW_DECK_ID,
  DEFAULT_SYSTEM_FOLDER_ID,
  isReviewDeckId,
  isSystemFolderId,
  type Anchor,
} from '../../core/model';
import type { SyncOp } from './engine';
import {
  containerExists,
  deleteDependencyOverride,
  deleteMemoryEvents,
  deleteRelatedRelation,
  insertDependencyOverride,
  insertMemoryEvent,
  insertMemoryRelation,
  isContainerLive,
  isMaterialNode,
  isMemoryRelationCycle,
  isRetiredMemoryEvent,
  lastMemoryEventAt,
  readActiveMemberships,
  readContainerParentRows,
  readContainerRemoval,
  readDependencyOverride,
  readDeletedEndpoint,
  readLatestMembershipPayload,
  readLatestMemoryEvent,
  readLatestRelationMemoryEvent,
  readMemoryEventIds,
  readMemoryEventsByIds,
  readRelatedRelation,
  readSystemCardParent,
  rememberDiscardedMemoryEvent,
  rememberRetiredMemoryEvent,
  saveRelatedRelation,
  updateContainerParent,
  writeRelatedRelation,
  writeReviewDeckId,
  writeSystemCardFolder,
  writeSystemCardParent,
  writeZoneContainerOff,
  writeZoneContainerOn,
} from '../store';

/** 只用到 query：Repository（门面）与 SqlCore（低层连接）都能传进来。 */
export type MemoryDb = { query: (sql: string) => any };

export const MEMORY_EVENT_PREFIX = 'memory:';
export type MemoryScope = 'relation' | 'prerequisite' | ZoneScope | 'system_card_parent';
type MemoryState = 'on' | 'off';

export type MemoryEdge = {
  scope: MemoryScope;

  a: string;

  b: string;
  state: MemoryState;

  payload: Record<string, unknown>;
};

type MemoryRow = {
  event_id: string;
  scope: string;
  a_id: string;
  b_id: string;
  state: string;
  payload: string;
  updated_at: number;
};

const zoneScopes = {
  review_deck: {
    containers: 'review_decks',
    memberships: 'review_cards',
    column: 'review_deck_id',
    membershipScope: 'review_deck_card',
    defaultId: DEFAULT_REVIEW_DECK_ID,
    validId: isReviewDeckId,
  },
  system_folder: {
    containers: 'system_folders',
    memberships: 'system_cards',
    column: 'folder_id',
    membershipScope: 'system_card',
    defaultId: DEFAULT_SYSTEM_FOLDER_ID,
    validId: isSystemFolderId,
  },
} as const;
type ZoneContainerScope = keyof typeof zoneScopes;
type ZoneMembershipScope = (typeof zoneScopes)[ZoneContainerScope]['membershipScope'];
type ZoneScope = ZoneContainerScope | ZoneMembershipScope;
type ZoneTables = (typeof zoneScopes)[ZoneContainerScope];
type Membership = { containerId: string; position?: number };

function isZoneContainer(scope: unknown): scope is ZoneContainerScope {
  return scope === 'review_deck' || scope === 'system_folder';
}
function isZoneScope(scope: unknown): scope is ZoneScope {
  return isZoneContainer(scope) || scope === 'review_deck_card' || scope === 'system_card';
}
function isCardParentScope(scope: unknown): scope is 'system_card_parent' {
  return scope === 'system_card_parent';
}
function zoneTables(scope: ZoneScope): ZoneTables {
  return isZoneContainer(scope)
    ? zoneScopes[scope]
    : scope === 'review_deck_card'
      ? zoneScopes.review_deck
      : zoneScopes.system_folder;
}
function validContainerId(tables: ZoneTables, value: unknown): value is string {
  return typeof value === 'string' && tables.validId(value) && value.split(':', 2)[1] !== '';
}
function positionValue(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value);
}
function membershipPayload(tables: ZoneTables, payload: unknown): Membership | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { containerId, position } = payload as Record<string, unknown>;
  if (!validContainerId(tables, containerId) || (position !== undefined && !positionValue(position))) return null;
  return { containerId, position };
}
function validZoneEdge(
  scope: ZoneScope,
  a: string,
  b: string,
  state: MemoryState,
  payload: Record<string, unknown>,
): boolean {
  const tables = zoneTables(scope);
  if (!isZoneContainer(scope))
    return b === '__membership__' && state === 'on' && membershipPayload(tables, payload) !== null;
  if (b !== '__container__' || !validContainerId(tables, a)) return false;
  if (state === 'off') return a !== tables.defaultId;
  const { title, parentId, position } = payload;
  return (
    typeof title === 'string' &&
    !!title.trim() &&
    positionValue(position) &&
    (parentId === null || validContainerId(tables, parentId)) &&
    (a === tables.defaultId ? parentId === null && position === -999999 : position > -999999)
  );
}

function resolveMembership(repository: MemoryDb, tables: ZoneTables, membership: Membership): Membership {
  const exists = containerExists(repository, tables, membership.containerId);
  return { ...membership, containerId: exists ? membership.containerId : tables.defaultId };
}

export function latestZoneMembership(repository: MemoryDb, scope: ZoneMembershipScope, id: string): Membership | null {
  const row = readLatestMembershipPayload(repository, scope, id);
  if (!row) return null;
  const tables = zoneTables(scope);
  const membership = membershipPayload(tables, JSON.parse(row.payload));
  return membership ? resolveMembership(repository, tables, membership) : null;
}

function writeZoneMembership(
  repository: MemoryDb,
  tables: ZoneTables,
  id: string,
  membership: Membership,
  at: number,
): void {
  const target = resolveMembership(repository, tables, membership);
  if (tables.membershipScope === 'system_card') {
    writeSystemCardFolder(repository, id, target.containerId, target.position ?? null, at);
  } else writeReviewDeckId(repository, id, target.containerId);
}

function restoreContainerMemberships(
  repository: MemoryDb,
  scope: ZoneContainerScope,
  tables: ZoneTables,
  id: string,
  at: number,
): void {
  const removed = readContainerRemoval(repository, scope, id);
  const memberships = readActiveMemberships(repository, tables, scope, id);
  for (const row of memberships) {
    if (removed) {
      if (Number(row.updated_at) > Number(removed.updated_at)) continue;
      if (Number(row.updated_at) === Number(removed.updated_at) && String(row.event_id) >= String(removed.event_id))
        continue;
    }
    const membership = membershipPayload(tables, JSON.parse(row.payload));
    if (membership) writeZoneMembership(repository, tables, row.a_id, membership, at);
  }
}

function reconcileContainerParents(repository: MemoryDb, scope: ZoneContainerScope): void {
  const tables = zoneTables(scope);
  const rows = readContainerParentRows(repository, tables, scope);
  const known = new Set(rows.map(row => row.id));
  const parents = new Map<string, string | null>();

  for (const { id, parent_id, desired, title, position } of rows) {
    let parent = id !== tables.defaultId && desired !== null && known.has(desired) ? desired : null;
    let cut = false;
    for (let ancestor = parent; ancestor !== null; ancestor = parents.get(ancestor) ?? null) {
      if (ancestor === id) {
        parent = null;
        cut = true;
        break;
      }
    }
    parents.set(id, parent);
    if (parent !== parent_id) updateContainerParent(repository, tables, id, parent);

    if (cut)
      recordMemoryEvent(repository, {
        scope,
        a: id,
        b: '__container__',
        state: 'on',
        payload: { title: String(title ?? ''), parentId: parent, position: Number(position) || 0 },
      });
  }
}

function systemParentFormsCycle(repository: MemoryDb, childId: string, parentId: string): boolean {
  const seen = new Set<string>([childId]);
  let cur: string | null = parentId;
  while (cur) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    const row = readSystemCardParent(repository, cur);
    cur = row?.parent_card_id ? String(row.parent_card_id) : null;
  }
  return false;
}

function writeZoneCardParent(repository: MemoryDb, edge: MemoryEdge, _at: number): void {
  if (edge.state === 'off') {
    writeSystemCardParent(repository, edge.a, null);
  } else {
    const parent = isMaterialNode(repository, edge.b);
    if (!parent || systemParentFormsCycle(repository, edge.a, edge.b)) throw Error(t('同步里的记忆关系无效。'));
    writeSystemCardParent(repository, edge.a, edge.b);
  }
}

function writeZoneContainer(repository: MemoryDb, edge: MemoryEdge & { scope: ZoneContainerScope }, at: number): void {
  const tables = zoneTables(edge.scope);
  if (edge.state === 'off') {
    writeZoneContainerOff(repository, tables, edge.a, at);
  } else {
    const { title, position } = edge.payload;
    const wasLive = isContainerLive(repository, tables, edge.a);
    writeZoneContainerOn(repository, tables, edge.a, title as string, position as number, at);
    if (!wasLive) restoreContainerMemberships(repository, edge.scope, tables, edge.a, at);
  }
  reconcileContainerParents(repository, edge.scope);
}

const eventId = (edge: MemoryEdge, at: number) =>
  MEMORY_EVENT_PREFIX +
  createHash('sha256')
    .update(JSON.stringify([edge.scope, edge.a, edge.b, edge.state, edge.payload, at]))
    .digest('hex');

export function recordMemoryEvent(repository: MemoryDb, edge: MemoryEdge, at = Date.now()): void {
  const last = lastMemoryEventAt(
    repository,
    edge.scope,
    edge.a,
    edge.scope === 'system_card_parent' ? undefined : edge.b,
  );
  const stamp = Math.max(at, Number(last?.at ?? 0) + 1);
  insertMemoryEvent(
    repository,
    eventId(edge, stamp),
    edge.scope,
    edge.a,
    edge.b,
    edge.state,
    JSON.stringify(edge.payload),
    stamp,
    at,
  );
}

export function relatedRoleForOtherEnd(role: 'parent' | 'child' | 'sibling') {
  return role === 'parent' ? 'child' : role === 'child' ? 'parent' : 'sibling';
}

export function recordRelatedRelation(repository: MemoryDb, a: string, b: string): void {
  const row = readRelatedRelation(repository, a, b);
  if (!row) return;
  const payload: MemoryEdge['payload'] = { kind: 'related', role: row.role ?? null };
  if (row.sourceId)
    Object.assign(payload, { sourceId: row.sourceId, anchor: row.anchor ? JSON.parse(String(row.anchor)) : null });
  recordMemoryEvent(repository, { scope: 'relation', a, b, state: 'on', payload });
}

export function saveRelatedHighlight(
  repository: MemoryDb,
  sourceId: string,
  targetId: string,
  anchor: Anchor | null,
  role?: 'parent' | 'child' | 'sibling',
): void {
  const [a, b] = [sourceId, targetId].sort();
  const encoded = anchor ? JSON.stringify(anchor) : null;
  const canonicalRole = role && sourceId !== a ? relatedRoleForOtherEnd(role) : role;
  const changed = saveRelatedRelation(repository, a, b, sourceId, encoded, canonicalRole ?? null);
  if (changed) recordRelatedRelation(repository, a, b);
}

export function collectMemoryGarbage(
  repository: MemoryDb & { transaction<T>(callback: () => T): T },
  now = Date.now(),
  retentionMs = 90 * 24 * 60 * 60 * 1000,
): number {
  const cutoff = now - Math.max(0, retentionMs);
  return repository.transaction(() => {
    const removed = deleteMemoryEvents(repository, cutoff);
    for (const id of removed) rememberRetiredMemoryEvent(repository, id);
    return removed.length;
  });
}

export function memoryEventIds(repository: MemoryDb): string[] {
  return readMemoryEventIds(repository, 'memory_events');
}
export function retiredMemoryEventIds(repository: MemoryDb): string[] {
  return readMemoryEventIds(repository, 'retired_memory_events');
}

export function memoryEventOps(repository: MemoryDb, ids: string[]): SyncOp[] {
  if (!ids.length) return [];

  const rows = readMemoryEventsByIds(repository, ids);
  return rows.map(row => ({
    id: String(row.event_id),
    kind: 'memory' as const,

    nodeId: String(row.a_id),
    reviewedAt: Number(row.updated_at),
    beforeState: '{}',
    afterState: encodeMemoryEdge(row),
    details: '{}',
    rating: null,
    action: String(row.scope),
    algorithmVersion: null,
    undoneAt: null,
  }));
}

function encodeMemoryEdge(row: MemoryRow): string {
  const payload = JSON.parse(row.payload || '{}');

  const scope = row.scope === 'relation' && payload.kind === 'sibling' ? 'sibling' : row.scope;
  return JSON.stringify({ scope, a: String(row.a_id), b: String(row.b_id), state: row.state, payload });
}

function relationKind(payload: MemoryEdge['payload']): 'memory' | 'related' | 'sibling' {
  return payload.kind === 'related' || payload.kind === 'sibling' ? payload.kind : 'memory';
}

function parse(edge: unknown): MemoryEdge {
  if (!edge || typeof edge !== 'object') throw Error(t('同步里的记忆关系无效。'));
  const value = edge as Omit<Partial<MemoryEdge>, 'scope'> & { scope?: unknown };
  if (
    (value.scope !== 'relation' &&
      value.scope !== 'prerequisite' &&
      value.scope !== 'sibling' &&
      !isZoneScope(value.scope) &&
      !isCardParentScope(value.scope)) ||
    typeof value.a !== 'string' ||
    !value.a ||
    typeof value.b !== 'string' ||
    !value.b ||
    value.a === value.b ||
    (value.state !== 'on' && value.state !== 'off')
  )
    throw Error(t('同步里的记忆关系无效。'));
  const payload = value.payload && typeof value.payload === 'object' ? (value.payload as Record<string, unknown>) : {};
  if (isCardParentScope(value.scope)) {
    if (value.state === 'off') return { scope: value.scope, a: value.a, b: value.b, state: 'off', payload: {} };
    return { scope: value.scope, a: value.a, b: value.b, state: 'on', payload: {} };
  }
  if (isZoneScope(value.scope)) {
    if (!validZoneEdge(value.scope, value.a, value.b, value.state, payload)) throw Error(t('同步里的记忆关系无效。'));
    return { scope: value.scope, a: value.a, b: value.b, state: value.state, payload };
  }
  if ((value.scope === 'sibling') !== (payload.kind === 'sibling')) throw Error(t('同步里的记忆关系无效。'));
  const scope = value.scope === 'sibling' ? 'relation' : value.scope;
  const [a, b] =
    scope === 'relation' && relationKind(payload) !== 'memory' ? [value.a, value.b].sort() : [value.a, value.b];
  return { scope, a, b, state: value.state, payload };
}

export function applyMemoryOp(
  repository: MemoryDb & { transaction<T>(callback: () => T): T },
  op: SyncOp,
  onZoneApplied?: () => void,
): 'applied' | 'skipped' {
  if (isRetiredMemoryEvent(repository, op.id)) return 'skipped';
  let edge: MemoryEdge;
  try {
    edge = parse(JSON.parse(op.afterState));
  } catch {
    return 'skipped';
  }
  const at = Math.max(0, Math.floor(Number(op.reviewedAt) || 0));
  if (!Number.isSafeInteger(at) || !at) return 'skipped';
  if (isCardParentScope(edge.scope)) {
    try {
      const applied = repository.transaction(() => {
        const known = readLatestMemoryEvent(repository, edge.scope, edge.a) as
          | Pick<MemoryRow, 'updated_at' | 'event_id'>
          | undefined;
        storeReceivedMemoryEvent(repository, op, edge, at);
        if (known && (at < known.updated_at || (at === known.updated_at && op.id <= known.event_id))) return false;
        writeZoneCardParent(repository, edge, at);
        return true;
      });
      if (applied) onZoneApplied?.();
      return applied ? 'applied' : 'skipped';
    } catch {
      return 'skipped';
    }
  }
  if (isZoneScope(edge.scope)) {
    const scope = edge.scope;
    try {
      const applied = repository.transaction(() => {
        const known = readLatestMemoryEvent(repository, scope, edge.a, edge.b) as
          | Pick<MemoryRow, 'updated_at' | 'event_id'>
          | undefined;
        storeReceivedMemoryEvent(repository, op, edge, at);
        if (known && (at < known.updated_at || (at === known.updated_at && op.id <= known.event_id))) return false;
        if (isZoneContainer(scope)) writeZoneContainer(repository, { ...edge, scope }, at);
        else {
          const tables = zoneTables(scope);
          writeZoneMembership(repository, tables, edge.a, membershipPayload(tables, edge.payload)!, at);
        }
        return true;
      });
      if (!applied) return 'skipped';
      onZoneApplied?.();
      return 'applied';
    } catch {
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
  try {
    if (edge.scope === 'relation') writeRelation(repository, edge);
    else writePrerequisite(repository, edge);
  } catch {
    return 'skipped';
  }
  storeReceivedMemoryEvent(repository, op, edge, at);
  return 'applied';
}

function storeReceivedMemoryEvent(repository: MemoryDb, op: SyncOp, edge: MemoryEdge, at: number): void {
  insertMemoryEvent(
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
    if (role !== undefined && role !== null && role !== 'parent' && role !== 'child' && role !== 'sibling')
      throw Error(t('同步里的记忆关系无效。'));
    if (
      hasAnchor &&
      ((sourceId !== parentId && sourceId !== childId) || (anchor !== null && !validRelatedAnchor(anchor)))
    )
      throw Error(t('同步里的记忆关系无效。'));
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
  for (const anchor of [dependentAnchor, prerequisiteAnchor]) {
    if (anchor !== undefined && anchor !== null && !validRelatedAnchor(anchor, 'prerequisite'))
      throw Error(t('同步里的记忆关系无效。'));
  }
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
