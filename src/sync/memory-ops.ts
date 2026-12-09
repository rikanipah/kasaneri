import { createHash } from 'node:crypto';
import { t } from '../core/i18n';
import {
  DEFAULT_REVIEW_DECK_ID,
  DEFAULT_SYSTEM_FOLDER_ID,
  isReviewDeckId,
  isSystemFolderId,
  type Anchor,
} from '../core/model';
import type { SyncOp } from './engine';
import { readEventIds } from './event-index';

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
  const exists = repository
    .query(`SELECT 1 FROM ${tables.containers} WHERE id=? AND deleted_at IS NULL`)
    .get(membership.containerId);
  return { ...membership, containerId: exists ? membership.containerId : tables.defaultId };
}

export function latestZoneMembership(repository: MemoryDb, scope: ZoneMembershipScope, id: string): Membership | null {
  const row = repository
    .query(`SELECT payload FROM memory_events WHERE scope=? AND a_id=? AND b_id='__membership__'
    AND state='on' ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
    .get(scope, id) as { payload: string } | undefined;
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
    repository
      .query(`UPDATE system_cards SET folder_id=?,
      position=COALESCE(?,(SELECT n.position FROM nodes n WHERE n.id=system_cards.node_id)),updated_at=MAX(updated_at,?)
      WHERE node_id=?`)
      .run(target.containerId, target.position ?? null, at, id);
  } else repository.query('UPDATE review_cards SET review_deck_id=? WHERE node_id=?').run(target.containerId, id);
}

function restoreContainerMemberships(
  repository: MemoryDb,
  scope: ZoneContainerScope,
  tables: ZoneTables,
  id: string,
  at: number,
): void {
  const removed = repository
    .query(`SELECT updated_at,event_id FROM memory_events
    WHERE scope=? AND a_id=? AND b_id='__container__' AND state='off'
    ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
    .get(scope, id) as { updated_at: number; event_id: string } | undefined;
  const memberships = repository
    .query(`SELECT e.a_id,e.payload,e.updated_at,e.event_id FROM memory_events e WHERE e.scope=? AND e.b_id='__membership__'
    AND e.state='on' AND json_extract(e.payload,'$.containerId')=? AND NOT EXISTS (
      SELECT 1 FROM memory_events newer WHERE newer.scope=e.scope AND newer.a_id=e.a_id AND newer.b_id=e.b_id
        AND (newer.updated_at,newer.event_id)>(e.updated_at,e.event_id)
    )`)
    .all(tables.membershipScope, id) as Array<{ a_id: string; payload: string; updated_at: number; event_id: string }>;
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
  const rows = repository
    .query(`SELECT c.id,c.parent_id,c.title,c.position,
      CASE WHEN e.event_id IS NULL THEN c.parent_id ELSE json_extract(e.payload,'$.parentId') END AS desired,
      COALESCE(e.updated_at,c.created_at) AS stamp,COALESCE(e.event_id,'') AS event
    FROM ${tables.containers} c LEFT JOIN memory_events e ON e.event_id=(
      SELECT event_id FROM memory_events WHERE scope=? AND a_id=c.id AND b_id='__container__'
      ORDER BY updated_at DESC,event_id DESC LIMIT 1
    ) WHERE c.deleted_at IS NULL ORDER BY stamp,event,c.id`)
    .all(scope) as Array<{
    id: string;
    parent_id: string | null;
    desired: string | null;
    title: string;
    position: number;
  }>;
  const known = new Set(rows.map(row => row.id));
  const parents = new Map<string, string | null>();
  const write = repository.query(`UPDATE ${tables.containers} SET parent_id=? WHERE id=?`);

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
    if (parent !== parent_id) write.run(parent, id);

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
  const read = repository.query('SELECT parent_card_id FROM system_cards WHERE node_id=?');
  while (cur) {
    if (seen.has(cur)) return true;
    seen.add(cur);
    const row = read.get(cur) as { parent_card_id: string | null } | undefined;
    cur = row?.parent_card_id ? String(row.parent_card_id) : null;
  }
  return false;
}

function writeZoneCardParent(repository: MemoryDb, edge: MemoryEdge, _at: number): void {
  if (edge.state === 'off') {
    repository.query('UPDATE system_cards SET parent_card_id=NULL WHERE node_id=?').run(edge.a);
  } else {
    const parent = repository
      .query(`SELECT 1 FROM nodes WHERE id=? AND kind='material' AND deleted_at IS NULL`)
      .get(edge.b);
    if (!parent || systemParentFormsCycle(repository, edge.a, edge.b)) throw Error(t('同步里的记忆关系无效。'));
    repository.query('UPDATE system_cards SET parent_card_id=? WHERE node_id=?').run(edge.b, edge.a);
  }
}

function writeZoneContainer(repository: MemoryDb, edge: MemoryEdge & { scope: ZoneContainerScope }, at: number): void {
  const tables = zoneTables(edge.scope);
  if (edge.state === 'off') {
    repository
      .query(`INSERT INTO ${tables.containers}(id,parent_id,title,position,created_at,updated_at,deleted_at)
      VALUES(?,NULL,'',0,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,deleted_at=excluded.deleted_at`)
      .run(edge.a, at, at, at);
    repository
      .query(`UPDATE ${tables.memberships} SET ${tables.column}=? WHERE ${tables.column}=?`)
      .run(tables.defaultId, edge.a);
    if (edge.scope === 'review_deck') repository.query('DELETE FROM deck_settings WHERE folder_id=?').run(edge.a);
  } else {
    const { title, position } = edge.payload;
    const wasLive = repository
      .query(`SELECT 1 FROM ${tables.containers} WHERE id=? AND deleted_at IS NULL`)
      .get(edge.a);
    repository
      .query(`INSERT INTO ${tables.containers}(id,parent_id,title,position,created_at,updated_at,deleted_at)
      VALUES(?,NULL,?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET
      title=excluded.title,position=excluded.position,updated_at=excluded.updated_at,deleted_at=NULL`)
      .run(edge.a, title, position, at, at);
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
  const last = (
    edge.scope === 'system_card_parent'
      ? repository
          .query('SELECT MAX(updated_at) AS at FROM memory_events WHERE scope=? AND a_id=?')
          .get(edge.scope, edge.a)
      : repository
          .query('SELECT MAX(updated_at) AS at FROM memory_events WHERE scope=? AND a_id=? AND b_id=?')
          .get(edge.scope, edge.a, edge.b)
  ) as { at: number | null } | undefined;
  const stamp = Math.max(at, Number(last?.at ?? 0) + 1);
  repository
    .query(`INSERT OR IGNORE INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    VALUES(?,?,?,?,?,?,?,?)`)
    .run(eventId(edge, stamp), edge.scope, edge.a, edge.b, edge.state, JSON.stringify(edge.payload), stamp, at);
}

export function relatedRoleForOtherEnd(role: 'parent' | 'child' | 'sibling') {
  return role === 'parent' ? 'child' : role === 'child' ? 'parent' : 'sibling';
}

export function recordRelatedRelation(repository: MemoryDb, a: string, b: string): void {
  const row = repository
    .query(`SELECT related_role AS role,source_id AS sourceId,anchor FROM card_relations
    WHERE parent_id=? AND child_id=? AND kind='related'`)
    .get(a, b);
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
  const changed = repository
    .query(`INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role)
    VALUES(?,?,'related',?,?,?) ON CONFLICT(parent_id,child_id,kind)
    DO UPDATE SET source_id=excluded.source_id,anchor=excluded.anchor,related_role=COALESCE(excluded.related_role,related_role)
    WHERE source_id IS NOT excluded.source_id OR anchor IS NOT excluded.anchor
      OR (excluded.related_role IS NOT NULL AND related_role IS NOT excluded.related_role)`)
    .run(a, b, sourceId, encoded, canonicalRole ?? null).changes;
  if (changed) recordRelatedRelation(repository, a, b);
}

export function collectMemoryGarbage(
  repository: MemoryDb & { transaction<T>(callback: () => T): T },
  now = Date.now(),
  retentionMs = 90 * 24 * 60 * 60 * 1000,
): number {
  const cutoff = now - Math.max(0, retentionMs);
  return repository.transaction(() => {
    const removed = repository
      .query(`DELETE FROM memory_events WHERE updated_at < ? AND EXISTS(
        SELECT 1 FROM memory_events newer
        WHERE newer.scope=memory_events.scope AND newer.a_id=memory_events.a_id
          AND (newer.scope='system_card_parent' OR newer.b_id=memory_events.b_id)
          AND (newer.scope<>'relation' OR json_extract(newer.payload,'$.kind') IS json_extract(memory_events.payload,'$.kind'))
          AND (newer.updated_at>memory_events.updated_at OR (
            memory_events.scope NOT IN ('relation','prerequisite') AND newer.updated_at=memory_events.updated_at
            AND newer.event_id>memory_events.event_id))) RETURNING event_id`)
      .all(cutoff) as Array<{ event_id: string }>;
    const remember = repository.query('INSERT OR IGNORE INTO retired_memory_events(event_id) VALUES(?)');
    for (const { event_id } of removed) remember.run(event_id);
    return removed.length;
  });
}

function readMemoryEventIds(repository: MemoryDb, table: 'memory_events' | 'retired_memory_events'): string[] {
  return readEventIds(repository.query('SELECT event_id FROM ' + table));
}
export function memoryEventIds(repository: MemoryDb): string[] {
  return readMemoryEventIds(repository, 'memory_events');
}
export function retiredMemoryEventIds(repository: MemoryDb): string[] {
  return readMemoryEventIds(repository, 'retired_memory_events');
}

export function memoryEventOps(repository: MemoryDb, ids: string[]): SyncOp[] {
  if (!ids.length) return [];

  const rows = repository
    .query('SELECT * FROM memory_events WHERE event_id IN(SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids)) as MemoryRow[];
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
  if (repository.query('SELECT 1 FROM retired_memory_events WHERE event_id=?').get(op.id)) return 'skipped';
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
        const known = repository
          .query(`SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=?
          ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
          .get(edge.scope, edge.a) as Pick<MemoryRow, 'updated_at' | 'event_id'> | undefined;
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
        const known = repository
          .query(`SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=? AND b_id=?
          ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
          .get(scope, edge.a, edge.b) as Pick<MemoryRow, 'updated_at' | 'event_id'> | undefined;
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
  const known = repository
    .query(`SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=? AND b_id=?
    AND (scope<>'relation' OR json_extract(payload,'$.kind') IS ?)
    ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
    .get(edge.scope, edge.a, edge.b, edge.scope === 'relation' ? relationKind(edge.payload) : null) as
    | Pick<MemoryRow, 'updated_at' | 'event_id'>
    | undefined;
  if (known && (at < known.updated_at || (at === known.updated_at && op.id <= known.event_id))) {
    storeReceivedMemoryEvent(repository, op, edge, at);
    return 'skipped';
  }
  if (edge.state === 'on') {
    const deleted = repository
      .query(`WITH endpoints(node_id) AS (VALUES (?),(?))
      SELECT e.node_id FROM endpoints e
      WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=e.node_id)
        AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=e.node_id)
        AND (EXISTS(SELECT 1 FROM trash t WHERE t.node_id=e.node_id AND t.purged_at IS NOT NULL)
          OR EXISTS(SELECT 1 FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id
            WHERE l.node_id=e.node_id AND v.value='null'))
      ORDER BY e.node_id LIMIT 1`)
      .get(edge.a, edge.b);
    if (deleted) {
      repository.query('INSERT OR IGNORE INTO sync_discarded_events VALUES(?,?)').run(op.id, String(deleted.node_id));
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
  repository
    .query(`INSERT OR IGNORE INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    VALUES(?,?,?,?,?,?,?,?)`)
    .run(op.id, edge.scope, edge.a, edge.b, edge.state, JSON.stringify(edge.payload), at, Date.now());
}
function writeRelation(repository: MemoryDb, edge: MemoryEdge): void {
  const kind = relationKind(edge.payload);
  const { a: parentId, b: childId } = edge;
  if (edge.state === 'off') {
    repository
      .query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?')
      .run(parentId, childId, kind);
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
    repository
      .query(`INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?,?,'related',?,?,?)
      ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET
        source_id=CASE WHEN ? THEN excluded.source_id ELSE source_id END,
        anchor=CASE WHEN ? THEN excluded.anchor ELSE anchor END,
        related_role=CASE WHEN ? THEN excluded.related_role ELSE related_role END`)
      .run(
        parentId,
        childId,
        typeof sourceId === 'string' && hasAnchor ? sourceId : null,
        hasAnchor && anchor !== null ? JSON.stringify(anchor) : null,
        role ?? null,
        Number(hasAnchor),
        Number(hasAnchor),
        Number(role !== undefined),
      );
    return;
  }
  if (kind === 'memory') {
    const cycle = repository
      .query(`WITH RECURSIVE d(id) AS (
      SELECT ? UNION SELECT r.child_id FROM card_relations r JOIN d ON r.parent_id=d.id WHERE r.kind='memory'
    ) SELECT EXISTS(SELECT 1 FROM d WHERE id=?) AS hit`)
      .get(childId, parentId) as { hit?: number } | undefined;
    if (cycle?.hit) throw Error(t('同步里的记忆关系无效。'));
  }
  repository
    .query('INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,?) ON CONFLICT DO NOTHING')
    .run(parentId, childId, kind);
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
  const row = repository
    .query(`SELECT mode,origin,dependent_anchor AS dependentAnchor,prerequisite_anchor AS prerequisiteAnchor
    FROM card_dependency_overrides WHERE dependent_id=? AND prerequisite_id=?`)
    .get(dependentId, prerequisiteId);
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
    repository
      .query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
      .run(edge.b, edge.a);
    return;
  }
  const mode = edge.payload.mode === 'ignore' ? 'ignore' : 'require';
  const origin = edge.payload.origin === 'tree' ? 'tree' : 'manual';
  const { dependentAnchor, prerequisiteAnchor } = edge.payload;
  for (const anchor of [dependentAnchor, prerequisiteAnchor]) {
    if (anchor !== undefined && anchor !== null && !validRelatedAnchor(anchor, 'prerequisite'))
      throw Error(t('同步里的记忆关系无效。'));
  }
  repository
    .query(`INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin,dependent_anchor,prerequisite_anchor)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin=excluded.origin,
      dependent_anchor=CASE WHEN ? THEN excluded.dependent_anchor ELSE dependent_anchor END,
      prerequisite_anchor=CASE WHEN ? THEN excluded.prerequisite_anchor ELSE prerequisite_anchor END`)
    .run(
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
