/** 记忆同步存储：memory_events 归并、关系与先修覆写、分区容器 SQL。 */
import type { EventRowsReader, ReadStatement, SelectReader, SqlQuery, WriteStatement } from './ops-sql';
import { systemFolderExists } from './system-card-sql';

type ZoneTables = {
  defaultId: string;
  validId: (id: string) => boolean;
} & (
  | {
      containers: 'review_decks';
      memberships: 'review_cards';
      column: 'review_deck_id';
      membershipScope: 'review_deck_card';
    }
  | { containers: 'system_folders'; memberships: 'system_cards'; column: 'folder_id'; membershipScope: 'system_card' }
);

export type MemoryRow = {
  event_id: string;
  scope: string;
  a_id: string;
  b_id: string;
  state: string;
  payload: string;
  updated_at: number;
};

export function containerExists(
  db: Parameters<typeof systemFolderExists>[0] & Parameters<typeof isContainerLive>[0],
  tables: ZoneTables,
  containerId: string,
  at: number,
): boolean {
  if (tables.membershipScope === 'system_card') return systemFolderExists(db, containerId, at);
  return isContainerLive(db, tables, containerId);
}

const readLatestMembershipPayloadSql = `SELECT payload,updated_at FROM memory_events WHERE scope=? AND a_id=? AND b_id='__membership__'
      AND state='on' ORDER BY updated_at DESC,event_id DESC LIMIT 1`;
export function readLatestMembershipPayload(
  db: SelectReader<typeof readLatestMembershipPayloadSql, 'get'>,
  scope: string,
  id: string,
): { payload: string; updated_at: number } | undefined {
  return db.query(readLatestMembershipPayloadSql).get(scope, id) as { payload: string; updated_at: number } | undefined;
}

const folderSql = `UPDATE system_cards SET folder_id=?,
    position=COALESCE(?,(SELECT n.position FROM nodes n WHERE n.id=system_cards.node_id)),updated_at=MAX(updated_at,?)
    WHERE node_id=?`;
export function writeSystemCardFolder(
  db: WriteStatement<typeof folderSql>,
  id: string,
  folderId: string,
  position: number | null,
  at: number,
): void {
  db.query(folderSql).run(folderId, position, at, id);
}

const deckSql = 'UPDATE review_cards SET review_deck_id=? WHERE node_id=?';
export function writeReviewDeckId(db: WriteStatement<typeof deckSql>, id: string, deckId: string): void {
  db.query(deckSql).run(deckId, id);
}

const readContainerRemovalSql = `SELECT updated_at,event_id FROM memory_events
      WHERE scope=? AND a_id=? AND b_id='__container__' AND state='off'
      ORDER BY updated_at DESC,event_id DESC LIMIT 1`;
export function readContainerRemoval(
  db: SelectReader<typeof readContainerRemovalSql, 'get'>,
  scope: string,
  id: string,
): { updated_at: number; event_id: string } | undefined {
  return db.query(readContainerRemovalSql).get(scope, id) as { updated_at: number; event_id: string } | undefined;
}

const readActiveMembershipsSql = `SELECT e.a_id,e.payload,e.updated_at,e.event_id FROM memory_events e WHERE e.scope=? AND e.b_id='__membership__'
      AND e.state='on' AND json_extract(e.payload,'$.containerId')=? AND NOT EXISTS (
        SELECT 1 FROM memory_events newer WHERE newer.scope=e.scope AND newer.a_id=e.a_id AND newer.b_id=e.b_id
          AND (newer.updated_at,newer.event_id)>(e.updated_at,e.event_id)
      )`;
export function readActiveMemberships(
  db: SelectReader<typeof readActiveMembershipsSql, 'all'>,
  tables: ZoneTables,
  scope: string,
  id: string,
): Array<{ a_id: string; payload: string; updated_at: number; event_id: string }> {
  return db.query(readActiveMembershipsSql).all(tables.membershipScope, id) as Array<{
    a_id: string;
    payload: string;
    updated_at: number;
    event_id: string;
  }>;
}

const readContainerParentRowsSql = (containers: ZoneTables['containers']) =>
  `SELECT c.id,c.parent_id,c.title,c.position,
      CASE WHEN e.event_id IS NULL THEN c.parent_id ELSE json_extract(e.payload,'$.parentId') END AS desired,
      COALESCE(e.updated_at,c.created_at) AS stamp,COALESCE(e.event_id,'') AS event
    FROM ${containers} c LEFT JOIN memory_events e ON e.event_id=(
      SELECT event_id FROM memory_events WHERE scope=? AND a_id=c.id AND b_id='__container__'
      ORDER BY updated_at DESC,event_id DESC LIMIT 1
    ) WHERE c.deleted_at IS NULL ORDER BY stamp,event,c.id` as const;
export function readContainerParentRows(
  db: SelectReader<ReturnType<typeof readContainerParentRowsSql>, 'all'>,
  tables: ZoneTables,
  scope: string,
): Array<{
  id: string;
  parent_id: string | null;
  desired: string | null;
  title: string;
  position: number;
}> {
  return db.query(readContainerParentRowsSql(tables.containers)).all(scope) as Array<{
    id: string;
    parent_id: string | null;
    desired: string | null;
    title: string;
    position: number;
  }>;
}

export function updateContainerParent(
  db: WriteStatement<`UPDATE ${ZoneTables['containers']} SET parent_id=? WHERE id=?`>,
  tables: ZoneTables,
  id: string,
  parentId: string | null,
): void {
  db.query(`UPDATE ${tables.containers} SET parent_id=? WHERE id=?`).run(parentId, id);
}

const offSql = (table: ZoneTables['containers']) =>
  `INSERT INTO ${table}(id,parent_id,title,position,created_at,updated_at,deleted_at)
    VALUES(?,NULL,'',0,?,?,?) ON CONFLICT(id) DO UPDATE SET updated_at=excluded.updated_at,deleted_at=excluded.deleted_at` as const;
const resetDeckSql = 'UPDATE review_cards SET review_deck_id=? WHERE review_deck_id=?';
const resetFolderSql = 'UPDATE system_cards SET folder_id=? WHERE folder_id=?';
const removeSettingsSql = 'DELETE FROM deck_settings WHERE folder_id=?';
export function writeZoneContainerOff(
  db: WriteStatement<
    ReturnType<typeof offSql> | typeof resetDeckSql | typeof resetFolderSql | typeof removeSettingsSql
  >,
  tables: ZoneTables,
  id: string,
  at: number,
): void {
  db.query(offSql(tables.containers)).run(id, at, at, at);
  db.query(tables.containers === 'review_decks' ? resetDeckSql : resetFolderSql).run(tables.defaultId, id);
  if (tables.containers === 'review_decks') db.query(removeSettingsSql).run(id);
}

const isContainerLiveSql = (containers: ZoneTables['containers']) =>
  `SELECT 1 FROM ${containers} WHERE id=? AND deleted_at IS NULL` as const;
export function isContainerLive(
  db: SelectReader<ReturnType<typeof isContainerLiveSql>, 'get'>,
  tables: ZoneTables,
  id: string,
): boolean {
  return Boolean(db.query(isContainerLiveSql(tables.containers)).get(id));
}

const onSql = (table: ZoneTables['containers']) =>
  `INSERT INTO ${table}(id,parent_id,title,position,created_at,updated_at,deleted_at)
    VALUES(?,NULL,?,?,?,?,NULL) ON CONFLICT(id) DO UPDATE SET
    title=excluded.title,position=excluded.position,updated_at=excluded.updated_at,deleted_at=NULL` as const;
export function writeZoneContainerOn(
  db: WriteStatement<ReturnType<typeof onSql>>,
  tables: ZoneTables,
  id: string,
  title: string,
  position: number,
  at: number,
): void {
  db.query(onSql(tables.containers)).run(id, title, position, at, at);
}

const lastMemoryEventAtSql = 'SELECT MAX(updated_at) AS at FROM memory_events WHERE scope=? AND a_id=?';
const lastMemoryEventAtByPairSql =
  'SELECT MAX(updated_at) AS at FROM memory_events WHERE scope=? AND a_id=? AND b_id=?';
export function lastMemoryEventAt(
  db: SelectReader<typeof lastMemoryEventAtSql | typeof lastMemoryEventAtByPairSql, 'get'>,
  scope: string,
  a: string,
  b?: string,
): { at: number | null } | undefined {
  return (
    b === undefined
      ? db.query(lastMemoryEventAtSql).get(scope, a)
      : db.query(lastMemoryEventAtByPairSql).get(scope, a, b)
  ) as { at: number | null } | undefined;
}

/** 父卡改挂按子卡归并，其余事件按完整边归并。 */
const lastMemoryEventTimesSql = `SELECT CASE WHEN k.value->>2 IS NULL
    THEN (SELECT MAX(updated_at) FROM memory_events WHERE scope=k.value->>0 AND a_id=k.value->>1)
    ELSE (SELECT MAX(updated_at) FROM memory_events WHERE scope=k.value->>0 AND a_id=k.value->>1 AND b_id=k.value->>2)
    END AS stamp FROM json_each(?) k ORDER BY k.key`;
export function lastMemoryEventTimes(
  db: SelectReader<typeof lastMemoryEventTimesSql, 'all'>,
  keys: [string, string, string | undefined][],
): number[] {
  return db
    .query(lastMemoryEventTimesSql)
    .all(JSON.stringify(keys))
    .map(row => Number(row.stamp ?? 0));
}

const rowsSql = `INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    SELECT value->>'event_id', value->>'scope', value->>'a_id', value->>'b_id', value->>'state', value->>'payload',
      value->>'updated_at', ? FROM json_each(?)`;
export function insertMemoryRows(db: WriteStatement<typeof rowsSql>, rows: MemoryRow[], at: number): void {
  db.query(rowsSql).run(at, JSON.stringify(rows));
}

const eventSql = `INSERT OR IGNORE INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at)
    VALUES(?,?,?,?,?,?,?,?)`;
export function insertMemoryEvent(
  db: WriteStatement<typeof eventSql>,
  eventId: string,
  scope: string,
  a: string,
  b: string,
  state: string,
  payload: string,
  updatedAt: number,
  createdAt: number,
): boolean {
  return Boolean(db.query(eventSql).run(eventId, scope, a, b, state, payload, updatedAt, createdAt).changes);
}

const readRelatedRelationSql = `SELECT related_role AS role,source_id AS sourceId,anchor FROM card_relations
      WHERE parent_id=? AND child_id=? AND kind='related'`;
export function readRelatedRelation(
  db: SelectReader<typeof readRelatedRelationSql, 'get'>,
  a: string,
  b: string,
): { role: string | null; sourceId: string | null; anchor: string | null } | undefined {
  return db.query(readRelatedRelationSql).get(a, b) as
    | { role: string | null; sourceId: string | null; anchor: string | null }
    | undefined;
}

const saveRelatedSql = `INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role)
        VALUES(?,?,'related',?,?,?) ON CONFLICT(parent_id,child_id,kind)
        DO UPDATE SET source_id=excluded.source_id,anchor=excluded.anchor,related_role=COALESCE(excluded.related_role,related_role)
        WHERE source_id IS NOT excluded.source_id OR anchor IS NOT excluded.anchor
          OR (excluded.related_role IS NOT NULL AND related_role IS NOT excluded.related_role)`;
export function saveRelatedRelation(
  db: WriteStatement<typeof saveRelatedSql>,
  a: string,
  b: string,
  sourceId: string,
  anchor: string | null,
  role: string | null,
): number {
  return Number(db.query(saveRelatedSql).run(a, b, sourceId, anchor, role).changes);
}

const writeRelatedSql = `INSERT INTO card_relations(parent_id,child_id,kind,source_id,anchor,related_role) VALUES(?,?,'related',?,?,?)
    ON CONFLICT(parent_id,child_id,kind) DO UPDATE SET
      source_id=CASE WHEN ? THEN excluded.source_id ELSE source_id END,
      anchor=CASE WHEN ? THEN excluded.anchor ELSE anchor END,
      related_role=CASE WHEN ? THEN excluded.related_role ELSE related_role END`;
/** 写入严格版关联关系：仅在对应字段确实变化时覆盖。 */
export function writeRelatedRelation(
  db: WriteStatement<typeof writeRelatedSql>,
  parentId: string,
  childId: string,
  sourceId: string | null,
  anchor: string | null,
  role: string | null,
  hasSource: number,
  hasAnchor: number,
  hasRole: number,
): void {
  db.query(writeRelatedSql).run(parentId, childId, sourceId, anchor, role, hasSource, hasAnchor, hasRole);
}

const deleteRelatedSql = 'DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?';
export function deleteRelatedRelation(
  db: WriteStatement<typeof deleteRelatedSql>,
  parentId: string,
  childId: string,
  kind: string,
): void {
  db.query(deleteRelatedSql).run(parentId, childId, kind);
}

const isMemoryRelationCycleSql = `WITH RECURSIVE d(id) AS (
      SELECT ? UNION SELECT r.child_id FROM card_relations r JOIN d ON r.parent_id=d.id WHERE r.kind='memory'
    ) SELECT EXISTS(SELECT 1 FROM d WHERE id=?) AS hit`;
export function isMemoryRelationCycle(
  db: ReadStatement<typeof isMemoryRelationCycleSql, 'get'>,
  childId: string,
  parentId: string,
): boolean {
  const hit = db.query(isMemoryRelationCycleSql).get(childId, parentId) as { hit?: number } | undefined;
  return Boolean(hit?.hit);
}

const insertRelationSql = 'INSERT INTO card_relations(parent_id,child_id,kind) VALUES(?,?,?) ON CONFLICT DO NOTHING';
export function insertMemoryRelation(
  db: WriteStatement<typeof insertRelationSql>,
  parentId: string,
  childId: string,
  kind: string,
): void {
  db.query(insertRelationSql).run(parentId, childId, kind);
}

const deleteMemoryEventsSql = `DELETE FROM memory_events WHERE updated_at < ? AND EXISTS(
        SELECT 1 FROM memory_events newer
        WHERE newer.scope=memory_events.scope AND newer.a_id=memory_events.a_id
          AND (newer.scope='system_card_parent' OR newer.b_id=memory_events.b_id)
          AND (newer.scope<>'relation' OR json_extract(newer.payload,'$.kind') IS json_extract(memory_events.payload,'$.kind'))
          AND (newer.updated_at>memory_events.updated_at OR (
            memory_events.scope NOT IN ('relation','prerequisite') AND newer.updated_at=memory_events.updated_at
            AND newer.event_id>memory_events.event_id))) RETURNING event_id`;
export function deleteMemoryEvents(
  db: { readonly query: (sql: typeof deleteMemoryEventsSql) => Pick<ReturnType<SqlQuery['query']>, 'all'> },
  cutoff: number,
): string[] {
  return db
    .query(deleteMemoryEventsSql)
    .all(cutoff)
    .map(row => String((row as { event_id: unknown }).event_id));
}

const rememberRetiredMemoryEventSql = 'INSERT OR IGNORE INTO retired_memory_events(event_id) VALUES(?)';
export function rememberRetiredMemoryEvent(
  db: { readonly query: (sql: typeof rememberRetiredMemoryEventSql) => Pick<ReturnType<SqlQuery['query']>, 'run'> },
  eventId: string,
): void {
  db.query(rememberRetiredMemoryEventSql).run(eventId);
}

type EventTable = 'memory_events' | 'retired_memory_events';
export function readMemoryEventIds<T extends EventTable>(
  db: SelectReader<`SELECT event_id FROM ${T}`, 'all'>,
  table: T,
): string[] {
  return db
    .query(`SELECT event_id FROM ${table}` as const)
    .all()
    .map(row => String((row as { event_id: unknown }).event_id));
}

export function readMemoryEventsByIds(db: EventRowsReader, ids: string[]): MemoryRow[] {
  return db
    .query('SELECT * FROM memory_events WHERE event_id IN(SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids)) as MemoryRow[];
}

const isRetiredMemoryEventSql = 'SELECT 1 FROM retired_memory_events WHERE event_id=?';
export function isRetiredMemoryEvent(
  db: SelectReader<typeof isRetiredMemoryEventSql, 'get'>,
  eventId: string,
): boolean {
  return Boolean(db.query(isRetiredMemoryEventSql).get(eventId));
}

const readLatestMemoryEventSql = `SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=?
            ORDER BY updated_at DESC,event_id DESC LIMIT 1`;
const readLatestMemoryEventByPairSql = `SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=? AND b_id=?
            ORDER BY updated_at DESC,event_id DESC LIMIT 1`;
export function readLatestMemoryEvent(
  db: SelectReader<typeof readLatestMemoryEventSql | typeof readLatestMemoryEventByPairSql, 'get'>,
  scope: string,
  a: string,
  b?: string,
): { updated_at: number; event_id: string } | undefined {
  return (
    b === undefined
      ? db.query(readLatestMemoryEventSql).get(scope, a)
      : db.query(readLatestMemoryEventByPairSql).get(scope, a, b)
  ) as { updated_at: number; event_id: string } | undefined;
}

const readLatestRelationMemoryEventSql = `SELECT updated_at,event_id FROM memory_events WHERE scope=? AND a_id=? AND b_id=?
      AND (scope<>'relation' OR COALESCE(json_extract(payload,'$.kind'),'memory') IS ?)
      ORDER BY updated_at DESC,event_id DESC LIMIT 1`;
export function readLatestRelationMemoryEvent(
  db: SelectReader<typeof readLatestRelationMemoryEventSql, 'get'>,
  scope: string,
  a: string,
  b: string,
  kind: string | null,
): { updated_at: number; event_id: string } | undefined {
  return db.query(readLatestRelationMemoryEventSql).get(scope, a, b, kind) as
    | { updated_at: number; event_id: string }
    | undefined;
}

const readDeletedEndpointSql = `WITH endpoints(node_id) AS (VALUES (?),(?))
      SELECT e.node_id FROM endpoints e
      WHERE NOT EXISTS(SELECT 1 FROM nodes n WHERE n.id=e.node_id)
        AND NOT EXISTS(SELECT 1 FROM sync_content_pending p WHERE p.node_id=e.node_id)
        AND (EXISTS(SELECT 1 FROM trash t WHERE t.node_id=e.node_id AND t.purged_at IS NOT NULL)
          OR EXISTS(SELECT 1 FROM sync_content_local l JOIN sync_content_versions v ON v.version_id=l.version_id
            WHERE l.node_id=e.node_id AND v.value='null'))
      ORDER BY e.node_id LIMIT 1`;
export function readDeletedEndpoint(
  db: ReadStatement<typeof readDeletedEndpointSql, 'get'>,
  a: string,
  b: string,
): { node_id: string } | undefined {
  return db.query(readDeletedEndpointSql).get(a, b) as { node_id: string } | undefined;
}

const discardSql = 'INSERT OR IGNORE INTO sync_discarded_events VALUES(?,?)';
export function rememberDiscardedMemoryEvent(
  db: WriteStatement<typeof discardSql>,
  eventId: string,
  nodeId: string,
): void {
  db.query(discardSql).run(eventId, nodeId);
}

const readDependencyOverrideSql = `SELECT mode,origin,dependent_anchor AS dependentAnchor,prerequisite_anchor AS prerequisiteAnchor
      FROM card_dependency_overrides WHERE dependent_id=? AND prerequisite_id=?`;
export function readDependencyOverride(
  db: SelectReader<typeof readDependencyOverrideSql, 'get'>,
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
  return db.query(readDependencyOverrideSql).get(dependentId, prerequisiteId) as
    | {
        mode: string;
        origin: string;
        dependentAnchor: string | null;
        prerequisiteAnchor: string | null;
      }
    | undefined;
}

const deleteOverrideSql = 'DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?';
export function deleteDependencyOverride(
  db: WriteStatement<typeof deleteOverrideSql>,
  prerequisiteId: string,
  dependentId: string,
): void {
  db.query(deleteOverrideSql).run(prerequisiteId, dependentId);
}

const insertOverrideSql = `INSERT INTO card_dependency_overrides(prerequisite_id,dependent_id,mode,origin,dependent_anchor,prerequisite_anchor)
    VALUES(?,?,?,?,?,?)
    ON CONFLICT(prerequisite_id,dependent_id) DO UPDATE SET mode=excluded.mode,origin=excluded.origin,
      dependent_anchor=CASE WHEN ? THEN excluded.dependent_anchor ELSE dependent_anchor END,
      prerequisite_anchor=CASE WHEN ? THEN excluded.prerequisite_anchor ELSE prerequisite_anchor END`;
export function insertDependencyOverride(
  db: WriteStatement<typeof insertOverrideSql>,
  prerequisiteId: string,
  dependentId: string,
  mode: string,
  origin: string,
  dependentAnchor: string | null,
  prerequisiteAnchor: string | null,
  hasDependent: number,
  hasPrerequisite: number,
): void {
  db.query(insertOverrideSql).run(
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
