/** 记忆同步存储：memory_events 归并、关系与先修覆写、分区容器 SQL。 */
import type { SqlQuery } from './ops-sql';
import { systemFolderExists } from './system-card-sql';

type ZoneTables = {
  containers: string;
  memberships: string;
  column: string;
  membershipScope: string;
  defaultId: string;
  validId: (id: string) => boolean;
};

export type MemoryRow = {
  event_id: string;
  scope: string;
  a_id: string;
  b_id: string;
  state: string;
  payload: string;
  updated_at: number;
};

export function containerExists(db: SqlQuery, tables: ZoneTables, containerId: string, at: number): boolean {
  if (tables.membershipScope === 'system_card') return systemFolderExists(db, containerId, at);
  return Boolean(db.query(`SELECT 1 FROM ${tables.containers} WHERE id=? AND deleted_at IS NULL`).get(containerId));
}

export function readLatestMembershipPayload(
  db: SqlQuery,
  scope: string,
  id: string,
): { payload: string; updated_at: number } | undefined {
  return db
    .query(`SELECT payload,updated_at FROM memory_events WHERE scope=? AND a_id=? AND b_id='__membership__'
      AND state='on' ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
    .get(scope, id) as { payload: string; updated_at: number } | undefined;
}

export function writeSystemCardFolder(
  db: SqlQuery,
  id: string,
  folderId: string,
  position: number | null,
  at: number,
): void {
  db.query(`UPDATE system_cards SET folder_id=?,
    position=COALESCE(?,(SELECT n.position FROM nodes n WHERE n.id=system_cards.node_id)),updated_at=MAX(updated_at,?)
    WHERE node_id=?`).run(folderId, position, at, id);
}

export function writeReviewDeckId(db: SqlQuery, id: string, deckId: string): void {
  db.query('UPDATE review_cards SET review_deck_id=? WHERE node_id=?').run(deckId, id);
}

export function readContainerRemoval(
  db: SqlQuery,
  scope: string,
  id: string,
): { updated_at: number; event_id: string } | undefined {
  return db
    .query(`SELECT updated_at,event_id FROM memory_events
      WHERE scope=? AND a_id=? AND b_id='__container__' AND state='off'
      ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
    .get(scope, id) as { updated_at: number; event_id: string } | undefined;
}

export function readActiveMemberships(
  db: SqlQuery,
  tables: ZoneTables,
  scope: string,
  id: string,
): Array<{ a_id: string; payload: string; updated_at: number; event_id: string }> {
  return db
    .query(`SELECT e.a_id,e.payload,e.updated_at,e.event_id FROM memory_events e WHERE e.scope=? AND e.b_id='__membership__'
      AND e.state='on' AND json_extract(e.payload,'$.containerId')=? AND NOT EXISTS (
        SELECT 1 FROM memory_events newer WHERE newer.scope=e.scope AND newer.a_id=e.a_id AND newer.b_id=e.b_id
          AND (newer.updated_at,newer.event_id)>(e.updated_at,e.event_id)
      )`)
    .all(tables.membershipScope, id) as Array<{
    a_id: string;
    payload: string;
    updated_at: number;
    event_id: string;
  }>;
}

export function readContainerParentRows(
  db: SqlQuery,
  tables: ZoneTables,
  scope: string,
): Array<{
  id: string;
  parent_id: string | null;
  desired: string | null;
  title: string;
  position: number;
}> {
  return db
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
}

export function updateContainerParent(db: SqlQuery, tables: ZoneTables, id: string, parentId: string | null): void {
  db.query(`UPDATE ${tables.containers} SET parent_id=? WHERE id=?`).run(parentId, id);
}

export function writeZoneContainerOff(db: SqlQuery, tables: ZoneTables, id: string, at: number): void {
  db.query(`INSERT INTO ${tables.containers}(id,parent_id,title,position,created_at,updated_at,deleted_at)
    VALUES(?,NULL,'',0,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,deleted_at=excluded.deleted_at`).run(
    id,
    at,
    at,
    at,
  );
  db.query(`UPDATE ${tables.memberships} SET ${tables.column}=? WHERE ${tables.column}=?`).run(tables.defaultId, id);
  if (tables.containers === 'review_decks') db.query('DELETE FROM deck_settings WHERE folder_id=?').run(id);
}

export function isContainerLive(db: SqlQuery, tables: ZoneTables, id: string): boolean {
  return Boolean(db.query(`SELECT 1 FROM ${tables.containers} WHERE id=? AND deleted_at IS NULL`).get(id));
}

export function writeZoneContainerOn(
  db: SqlQuery,
  tables: ZoneTables,
  id: string,
  title: string,
  position: number,
  at: number,
): void {
  db.query(`INSERT INTO ${tables.containers}(id,parent_id,title,position,created_at,updated_at,deleted_at)
    VALUES(?,NULL,?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET
    title=excluded.title,position=excluded.position,updated_at=excluded.updated_at,deleted_at=NULL`).run(
    id,
    title,
    position,
    at,
    at,
  );
}

export function lastMemoryEventAt(
  db: SqlQuery,
  scope: string,
  a: string,
  b?: string,
): { at: number | null } | undefined {
  return (
    b === undefined
      ? db.query('SELECT MAX(updated_at) AS at FROM memory_events WHERE scope=? AND a_id=?').get(scope, a)
      : db.query('SELECT MAX(updated_at) AS at FROM memory_events WHERE scope=? AND a_id=? AND b_id=?').get(scope, a, b)
  ) as { at: number | null } | undefined;
}

/** 父卡改挂按子卡归并，其余事件按完整边归并。 */
export function lastMemoryEventTimes(db: SqlQuery, keys: [string, string, string | undefined][]): number[] {
  return db
    .query(`SELECT CASE WHEN k.value->>2 IS NULL
    THEN (SELECT MAX(updated_at) FROM memory_events WHERE scope=k.value->>0 AND a_id=k.value->>1)
    ELSE (SELECT MAX(updated_at) FROM memory_events WHERE scope=k.value->>0 AND a_id=k.value->>1 AND b_id=k.value->>2)
    END AS stamp FROM json_each(?) k ORDER BY k.key`)
    .all(JSON.stringify(keys))
    .map(row => Number(row.stamp ?? 0));
}

export function insertMemoryRows(db: SqlQuery, rows: MemoryRow[], at: number): void {
  db.query(`INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    SELECT value->>'event_id', value->>'scope', value->>'a_id', value->>'b_id', value->>'state', value->>'payload',
      value->>'updated_at', ? FROM json_each(?)`).run(at, JSON.stringify(rows));
}

export function insertMemoryEvent(
  db: SqlQuery,
  eventId: string,
  scope: string,
  a: string,
  b: string,
  state: string,
  payload: string,
  updatedAt: number,
  createdAt: number,
): boolean {
  return Boolean(
    db
      .query(`INSERT OR IGNORE INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    VALUES(?,?,?,?,?,?,?,?)`)
      .run(eventId, scope, a, b, state, payload, updatedAt, createdAt).changes,
  );
}

export function readRelatedRelation(
  db: SqlQuery,
  a: string,
  b: string,
): { role: string | null; sourceId: string | null; anchor: string | null } | undefined {
  return db
    .query(`SELECT related_role AS role,source_id AS sourceId,anchor FROM card_relations
      WHERE parent_id=? AND child_id=? AND kind='related'`)
    .get(a, b) as { role: string | null; sourceId: string | null; anchor: string | null } | undefined;
}

export function saveRelatedRelation(
  db: SqlQuery,
  a: string,
  b: string,
  sourceId: string,
  anchor: string | null,
  role: string | null,
): number {
  return Number(
    db
      .query(`INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role)
        VALUES(?,?,'related',?,?,?) ON CONFLICT(parent_id,child_id,kind)
        DO UPDATE SET source_id=excluded.source_id,anchor=excluded.anchor,related_role=COALESCE(excluded.related_role,related_role)
        WHERE source_id IS NOT excluded.source_id OR anchor IS NOT excluded.anchor
          OR (excluded.related_role IS NOT NULL AND related_role IS NOT excluded.related_role)`)
      .run(a, b, sourceId, anchor, role).changes,
  );
}

/** 写入严格版关联关系：仅在对应字段确实变化时覆盖。 */
export function writeRelatedRelation(
  db: SqlQuery,
  parentId: string,
  childId: string,
  sourceId: string | null,
  anchor: string | null,
  role: string | null,
  hasSource: number,
  hasAnchor: number,
  hasRole: number,
): void {
  db.query(`INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?,?,'related',?,?,?)
    ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET
      source_id=CASE WHEN ? THEN excluded.source_id ELSE source_id END,
      anchor=CASE WHEN ? THEN excluded.anchor ELSE anchor END,
      related_role=CASE WHEN ? THEN excluded.related_role ELSE related_role END`).run(
    parentId,
    childId,
    sourceId,
    anchor,
    role,
    hasSource,
    hasAnchor,
    hasRole,
  );
}

export function deleteRelatedRelation(db: SqlQuery, parentId: string, childId: string, kind: string): void {
  db.query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?').run(parentId, childId, kind);
}

export function isMemoryRelationCycle(db: SqlQuery, childId: string, parentId: string): boolean {
  const hit = db
    .query(`WITH RECURSIVE d(id) AS (
      SELECT ? UNION SELECT r.child_id FROM card_relations r JOIN d ON r.parent_id=d.id WHERE r.kind='memory'
    ) SELECT EXISTS(SELECT 1 FROM d WHERE id=?) AS hit`)
    .get(childId, parentId) as { hit?: number } | undefined;
  return Boolean(hit?.hit);
}

export function insertMemoryRelation(db: SqlQuery, parentId: string, childId: string, kind: string): void {
  db.query('INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,?) ON CONFLICT DO NOTHING').run(
    parentId,
    childId,
    kind,
  );
}

export function deleteMemoryEvents(db: SqlQuery, cutoff: number): string[] {
  return db
    .query(`DELETE FROM memory_events WHERE updated_at < ? AND EXISTS(
        SELECT 1 FROM memory_events newer
        WHERE newer.scope=memory_events.scope AND newer.a_id=memory_events.a_id
          AND (newer.scope='system_card_parent' OR newer.b_id=memory_events.b_id)
          AND (newer.scope<>'relation' OR json_extract(newer.payload,'$.kind') IS json_extract(memory_events.payload,'$.kind'))
          AND (newer.updated_at>memory_events.updated_at OR (
            memory_events.scope NOT IN ('relation','prerequisite') AND newer.updated_at=memory_events.updated_at
            AND newer.event_id>memory_events.event_id))) RETURNING event_id`)
    .all(cutoff)
    .map(row => String((row as { event_id: unknown }).event_id));
}

export function rememberRetiredMemoryEvent(db: SqlQuery, eventId: string): void {
  db.query('INSERT OR IGNORE INTO retired_memory_events(event_id) VALUES(?)').run(eventId);
}

export function readMemoryEventIds(db: SqlQuery, table: 'memory_events' | 'retired_memory_events'): string[] {
  return db
    .query('SELECT event_id FROM ' + table)
    .all()
    .map(row => String((row as { event_id: unknown }).event_id));
}

export function readMemoryEventsByIds(db: SqlQuery, ids: string[]): MemoryRow[] {
  return db
    .query('SELECT * FROM memory_events WHERE event_id IN(SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids)) as MemoryRow[];
}

export function isRetiredMemoryEvent(db: SqlQuery, eventId: string): boolean {
  return Boolean(db.query('SELECT 1 FROM retired_memory_events WHERE event_id=?').get(eventId));
}

export function readLatestMemoryEvent(
  db: SqlQuery,
  scope: string,
  a: string,
  b?: string,
): { updated_at: number; event_id: string } | undefined {
  return (
    b === undefined
      ? db
          .query(`SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=?
            ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
          .get(scope, a)
      : db
          .query(`SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=? AND b_id=?
            ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
          .get(scope, a, b)
  ) as { updated_at: number; event_id: string } | undefined;
}

export function readLatestRelationMemoryEvent(
  db: SqlQuery,
  scope: string,
  a: string,
  b: string,
  kind: string | null,
): { updated_at: number; event_id: string } | undefined {
  return db
    .query(`SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=? AND b_id=?
      AND (scope<>'relation' OR COALESCE(json_extract(payload,'$.kind'),'memory') IS ?)
      ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
    .get(scope, a, b, kind) as { updated_at: number; event_id: string } | undefined;
}

export function readDeletedEndpoint(db: SqlQuery, a: string, b: string): { node_id: string } | undefined {
  return db
    .query(`WITH endpoints(node_id) AS (VALUES (?),(?))
      SELECT e.node_id FROM endpoints e
      WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=e.node_id)
        AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=e.node_id)
        AND (EXISTS(SELECT 1 FROM trash t WHERE t.node_id=e.node_id AND t.purged_at IS NOT NULL)
          OR EXISTS(SELECT 1 FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id
            WHERE l.node_id=e.node_id AND v.value='null'))
      ORDER BY e.node_id LIMIT 1`)
    .get(a, b) as { node_id: string } | undefined;
}

export function rememberDiscardedMemoryEvent(db: SqlQuery, eventId: string, nodeId: string): void {
  db.query('INSERT OR IGNORE INTO sync_discarded_events VALUES(?,?)').run(eventId, nodeId);
}

export function readDependencyOverride(
  db: SqlQuery,
  dependentId: string,
  prerequisiteId: string,
):
  | {
      mode: string;
      origin: string;
      dependentAnchor: string | null;
      prerequisiteAnchor: string | null;
    }
  | undefined {
  return db
    .query(`SELECT mode,origin,dependent_anchor AS dependentAnchor,prerequisite_anchor AS prerequisiteAnchor
      FROM card_dependency_overrides WHERE dependent_id=? AND prerequisite_id=?`)
    .get(dependentId, prerequisiteId) as
    | {
        mode: string;
        origin: string;
        dependentAnchor: string | null;
        prerequisiteAnchor: string | null;
      }
    | undefined;
}

export function deleteDependencyOverride(db: SqlQuery, prerequisiteId: string, dependentId: string): void {
  db.query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?').run(
    prerequisiteId,
    dependentId,
  );
}

export function insertDependencyOverride(
  db: SqlQuery,
  prerequisiteId: string,
  dependentId: string,
  mode: string,
  origin: string,
  dependentAnchor: string | null,
  prerequisiteAnchor: string | null,
  hasDependent: number,
  hasPrerequisite: number,
): void {
  db.query(`INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin,dependent_anchor,prerequisite_anchor)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin=excluded.origin,
      dependent_anchor=CASE WHEN ? THEN excluded.dependent_anchor ELSE dependent_anchor END,
      prerequisite_anchor=CASE WHEN ? THEN excluded.prerequisite_anchor ELSE prerequisite_anchor END`).run(
    prerequisiteId,
    dependentId,
    mode,
    origin,
    dependentAnchor,
    prerequisiteAnchor,
    hasDependent,
    hasPrerequisite,
  );
}
