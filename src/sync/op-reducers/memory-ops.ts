/** 记录并规约关系、先修与分区容器同步事件。 */
import { createHash } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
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
  relatedSlot,
  deleteMemoryEvents,
  insertMemoryEvent,
  insertMemoryRows,
  isContainerLive,
  latestSystemParentId,
  lastMemoryEventAt,
  lastMemoryEventTimes,
  readActiveMemberships,
  readContainerParentRows,
  readContainerRemoval,
  readLatestMembershipPayload,
  readMemoryEventIds,
  type EventRowsReader,
  readMemoryEventsByIds,
  readRelatedRelation,
  projectSystemFolders,
  systemParentFolder,
  rememberRetiredMemoryEvent,
  saveRelatedRelation,
  updateContainerParent,
  writeReviewDeckId,
  writeSystemCardFolder,
  writeSystemCardParent,
  writeZoneContainerOff,
  writeZoneContainerOn,
} from '../store';

/** 只用到 query：Repository（门面）与 SqlCore（低层连接）都能传进来。 */
export type MemoryDb = { query: (sql: string) => StatementSync };
export const MEMORY_EVENT_PREFIX = 'memory:';
export type MemoryScope = 'relation' | 'prerequisite' | ZoneScope | 'system_card_parent';
type MemoryState = 'on' | 'off';

export type MemoryPayload = {
  reverseSlot?: boolean;
  containerId?: unknown;
  position?: unknown;
  title?: unknown;
  parentId?: unknown;
  sourceId?: unknown;
  anchor?: unknown;
  mode?: unknown;
  relatedRole?: unknown;
  kind?: unknown;
  role?: unknown;
  origin?: unknown;
  dependentAnchor?: unknown;
  prerequisiteAnchor?: unknown;
};
export type MemoryEdge = { scope: MemoryScope; a: string; b: string; state: MemoryState; payload: MemoryPayload };

export type MemoryRow = {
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

export function isZoneContainer(scope: unknown): scope is ZoneContainerScope {
  return scope === 'review_deck' || scope === 'system_folder';
}
export function isZoneScope(scope: unknown): scope is ZoneScope {
  return isZoneContainer(scope) || scope === 'review_deck_card' || scope === 'system_card';
}
export function isCardParentScope(scope: unknown): scope is 'system_card_parent' {
  return scope === 'system_card_parent';
}
export function zoneTables(scope: ZoneScope): ZoneTables {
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
export function membershipPayload(tables: ZoneTables, payload: unknown): Membership | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { containerId, position } = payload as MemoryPayload;
  if (!validContainerId(tables, containerId) || (position !== undefined && !positionValue(position))) return null;
  return { containerId, position };
}
function validZoneEdge(scope: ZoneScope, a: string, b: string, state: MemoryState, payload: MemoryPayload): boolean {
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

function resolveMembership(repository: MemoryDb, tables: ZoneTables, membership: Membership, at: number): Membership {
  const exists = containerExists(repository, tables, membership.containerId, at);
  return { ...membership, containerId: exists ? membership.containerId : tables.defaultId };
}

export function latestZoneMembership(repository: MemoryDb, scope: ZoneMembershipScope, id: string): Membership | null {
  const row = readLatestMembershipPayload(repository, scope, id);
  if (!row) return null;
  const tables = zoneTables(scope);
  const membership = membershipPayload(tables, JSON.parse(row.payload));
  return membership ? resolveMembership(repository, tables, membership, row.updated_at) : null;
}

export function writeZoneMembership(
  repository: MemoryDb,
  tables: ZoneTables,
  id: string,
  membership: Membership,
  at: number,
): void {
  const target = resolveMembership(repository, tables, membership, at);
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

export function latestSystemCardParent(repository: MemoryDb, childId: string): { id: string; folderId: string } | null {
  const id = latestSystemParentId(repository, childId);
  if (!id) return null;
  const folderId = systemParentFolder(repository, childId, id);
  return folderId ? { id, folderId } : null;
}

export function writeZoneCardParent(repository: MemoryDb, edge: MemoryEdge, _at: number): boolean {
  if (edge.state === 'on' && !systemParentFolder(repository, edge.a, edge.b)) return false;
  writeSystemCardParent(repository, edge.a, edge.state === 'off' ? null : edge.b);
  return true;
}

/** 每页只登记变化的卡和恢复的文件夹；所有父边落定后，在同一事务内一次修复归属。 */
export function systemCardProjection(repository: MemoryDb) {
  const cards = new Set<string>();
  const folders = new Set<string>();
  return {
    add(scope: MemoryScope, id: string) {
      (scope === 'system_folder' ? folders : cards).add(id);
    },
    flush: () => projectSystemFolders(repository, cards, folders, DEFAULT_SYSTEM_FOLDER_ID),
  };
}

export function projectSystemChange(
  repository: MemoryDb,
  edge: MemoryEdge,
  batch?: ReturnType<typeof systemCardProjection>,
): boolean {
  const projection = batch ?? systemCardProjection(repository);
  projection.add(edge.scope, edge.a);
  return !batch && projection.flush();
}

export function writeZoneContainer(
  repository: MemoryDb,
  edge: MemoryEdge & { scope: ZoneContainerScope },
  at: number,
  batch?: ReturnType<typeof systemCardProjection>,
): void {
  const tables = zoneTables(edge.scope);
  if (edge.state === 'off') {
    writeZoneContainerOff(repository, tables, edge.a, at);
  } else {
    const { title, position } = edge.payload;
    const wasLive = isContainerLive(repository, tables, edge.a);
    writeZoneContainerOn(repository, tables, edge.a, title as string, position as number, at);
    if (!wasLive) {
      if (edge.scope === 'system_folder') projectSystemChange(repository, edge, batch);
      else restoreContainerMemberships(repository, edge.scope, tables, edge.a, at);
    }
  }
  reconcileContainerParents(repository, edge.scope);
}

const eventId = (edge: MemoryEdge, at: number) =>
  MEMORY_EVENT_PREFIX +
  createHash('sha256')
    .update(JSON.stringify([edge.scope, edge.a, edge.b, edge.state, edge.payload, at]))
    .digest('hex');

function memoryKey(edge: MemoryEdge): [MemoryScope, string, string | undefined] {
  return [edge.scope, edge.a, edge.scope === 'system_card_parent' ? undefined : edge.b];
}

function localEvent(edge: MemoryEdge, at: number, last: number): MemoryRow {
  const stamp = Math.max(at, last + 1);
  return {
    event_id: eventId(edge, stamp),
    scope: edge.scope,
    a_id: edge.a,
    b_id: edge.b,
    state: edge.state,
    payload: JSON.stringify(edge.payload),
    updated_at: stamp,
  };
}

type MemoryEventWriter = Parameters<typeof lastMemoryEventAt>[0] & Parameters<typeof insertMemoryEvent>[0];
type RelatedEventWriter = MemoryEventWriter & Parameters<typeof readRelatedRelation>[0];

export function recordMemoryEvent(repository: MemoryEventWriter, edge: MemoryEdge, at = Date.now()): void {
  const last = lastMemoryEventAt(repository, ...memoryKey(edge));
  const row = localEvent(edge, at, Number(last?.at ?? 0));
  insertMemoryEvent(
    repository,
    row.event_id,
    row.scope,
    row.a_id,
    row.b_id,
    row.state,
    row.payload,
    row.updated_at,
    at,
  );
}

/** 在调用方的事务内分批登记；同一批的重复边也按单项写入顺序递增时间。 */
export function recordMemoryEvents(repository: MemoryDb, edges: Iterable<MemoryEdge>, at = Date.now()): void {
  const batch: MemoryEdge[] = [];
  const flush = () => {
    const keys = batch.map(memoryKey);
    const previous = lastMemoryEventTimes(repository, keys);
    const latest = new Map<string, number>();
    const rows = batch.map((edge, index) => {
      const key = JSON.stringify(keys[index]);
      const row = localEvent(edge, at, latest.get(key) ?? previous[index]);
      latest.set(key, row.updated_at);
      return row;
    });
    insertMemoryRows(repository, rows, at);
    batch.length = 0;
  };
  for (const edge of edges) {
    batch.push(edge);
    if (batch.length === 128) flush();
  }
  if (batch.length) flush();
}

export function relatedRoleForOtherEnd(role: 'parent' | 'child' | 'sibling') {
  return role === 'parent' ? 'child' : role === 'child' ? 'parent' : 'sibling';
}

export function recordRelatedRelation(repository: RelatedEventWriter, a: string, b: string): void {
  const row = readRelatedRelation(repository, a, b);
  if (!row) return;
  const payload: MemoryEdge['payload'] = { kind: 'related', role: row.role ?? null };
  if (a > b) payload.reverseSlot = true;
  if (row.sourceId)
    Object.assign(payload, { sourceId: row.sourceId, anchor: row.anchor ? JSON.parse(String(row.anchor)) : null });
  recordMemoryEvent(repository, { scope: 'relation', a, b, state: 'on', payload });
}

export function saveRelatedHighlight(
  repository: RelatedEventWriter & Parameters<typeof relatedSlot>[0] & Parameters<typeof saveRelatedRelation>[0],
  sourceId: string,
  targetId: string,
  anchor: Anchor | null,
  role?: 'parent' | 'child' | 'sibling',
): void {
  const { a, b, role: canonicalRole } = relatedSlot(repository, sourceId, targetId, role);
  const encoded = anchor ? JSON.stringify(anchor) : null;
  const changed = saveRelatedRelation(repository, a, b, sourceId, encoded, canonicalRole ?? null);
  if (changed) recordRelatedRelation(repository, a, b);
}

export function collectMemoryGarbage(
  repository: Parameters<typeof deleteMemoryEvents>[0] &
    Parameters<typeof rememberRetiredMemoryEvent>[0] & { transaction<T>(callback: () => T): T },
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

export function memoryEventIds(repository: Parameters<typeof readMemoryEventIds<'memory_events'>>[0]): string[] {
  return readMemoryEventIds(repository, 'memory_events');
}
export function retiredMemoryEventIds(
  repository: Parameters<typeof readMemoryEventIds<'retired_memory_events'>>[0],
): string[] {
  return readMemoryEventIds(repository, 'retired_memory_events');
}

export function memoryEventOps(repository: EventRowsReader, ids: string[]): SyncOp[] {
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

export function relationKind(payload: MemoryEdge['payload']): 'memory' | 'related' | 'sibling' {
  return payload.kind === 'related' || payload.kind === 'sibling' ? payload.kind : 'memory';
}

export function parse(edge: unknown): MemoryEdge {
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
  const payload = value.payload && typeof value.payload === 'object' ? (value.payload as MemoryPayload) : {};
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
    scope === 'relation' &&
    relationKind(payload) !== 'memory' &&
    !(payload.kind === 'related' && payload.reverseSlot === true)
      ? [value.a, value.b].sort()
      : [value.a, value.b];
  return { scope, a, b, state: value.state, payload };
}
