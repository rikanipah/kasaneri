/** 体系树中提取卡的直属父边校验、文件夹可用性与整支归属投影。 */
import type { SqlQuery } from './ops-sql';

/** 文件夹删除至恢复之间的归属不能因接收顺序不同而生效。 */
const systemFolderAvailable = (id: string, at: string) => `(SELECT c.state FROM memory_events c
  WHERE c.scope='system_folder' AND c.a_id=${id} AND c.b_id='__container__' AND c.updated_at<=${at}
  ORDER BY c.updated_at DESC,c.event_id DESC LIMIT 1) IS NOT 'off'`;

export function systemFolderExists(db: SqlQuery, containerId: string, at: number): boolean {
  return Boolean(
    db
      .query(`SELECT 1 FROM system_folders f WHERE f.id=? AND f.deleted_at IS NULL
      AND ${systemFolderAvailable('f.id', '?')}`)
      .get(containerId, at),
  );
}

export function hasParentNode(db: SqlQuery, id: string): boolean {
  return Boolean(db.query('SELECT 1 FROM nodes WHERE id=?').get(id));
}

export function latestSystemParentId(db: SqlQuery, childId: string): string | null {
  const edge = db
    .query(`SELECT state,b_id FROM memory_events WHERE scope='system_card_parent' AND a_id=?
    ORDER BY updated_at DESC,event_id DESC LIMIT 1`)
    .get(childId);
  return edge?.state === 'on' ? String(edge.b_id) : null;
}

/** 直属边与迟到卡共用祖先校验，不允许接入自身或已成环的链。 */
export function systemParentFolder(db: SqlQuery, childId: string, parentId: string): string | null {
  const row = db
    .query(`WITH RECURSIVE chain(id) AS (
      SELECT ? UNION SELECT c.parent_card_id FROM chain p JOIN system_cards c ON c.node_id=p.id
      WHERE c.parent_card_id IS NOT NULL
    ) SELECT s.folder_id FROM system_cards s JOIN nodes n ON n.id=s.node_id
    WHERE s.node_id=? AND n.kind='material' AND n.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM chain WHERE id=?)
      AND EXISTS (SELECT 1 FROM chain p JOIN system_cards c ON c.node_id=p.id WHERE c.parent_card_id IS NULL)`)
    .get(parentId, parentId, childId);
  return row ? String(row.folder_id) : null;
}

export function writeSystemCardParent(db: SqlQuery, childId: string, parentId: string | null): void {
  db.query('UPDATE system_cards SET parent_card_id=? WHERE node_id=?').run(parentId, childId);
}

/** 只沿本批命中的分支向下投影；直属父边生效时继承其分类，断边后按本卡胜出的归属恢复。 */
export function projectSystemFolders(
  db: SqlQuery,
  cards: ReadonlySet<string>,
  folders: ReadonlySet<string>,
  defaultId: string,
): boolean {
  if (!cards.size && !folders.size) return false;
  const args = [JSON.stringify([...cards])];
  const restored = folders.size
    ? `UNION SELECT e.a_id FROM memory_events e
    WHERE e.scope='system_card' AND e.b_id='__membership__' AND e.state='on'
      AND json_extract(e.payload,'$.containerId') IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM memory_events newer WHERE newer.scope=e.scope AND newer.a_id=e.a_id
        AND newer.b_id=e.b_id AND (newer.updated_at,newer.event_id)>(e.updated_at,e.event_id))`
    : '';
  if (folders.size) args.push(JSON.stringify([...folders]));
  const result = db
    .query(`WITH RECURSIVE affected(id) AS (
    SELECT value FROM json_each(?) ${restored}
    UNION SELECT c.node_id FROM affected a JOIN system_cards c ON c.parent_card_id=a.id
  ), roots AS (
    SELECT c.node_id,c.folder_id,c.parent_card_id FROM affected a JOIN system_cards c ON c.node_id=a.id
    WHERE c.parent_card_id IS NULL OR c.parent_card_id NOT IN (SELECT id FROM affected)
  ), projected(id,folder) AS (
    SELECT r.node_id,COALESCE(p.folder_id,CASE
      WHEN e.event_id IS NULL THEN r.folder_id
      WHEN f.id IS NOT NULL AND ${systemFolderAvailable('f.id', 'e.updated_at')} THEN f.id
      ELSE ? END)
    FROM roots r LEFT JOIN system_cards p ON p.node_id=r.parent_card_id
    LEFT JOIN memory_events e ON e.event_id=(
      SELECT event_id FROM memory_events WHERE scope='system_card' AND a_id=r.node_id AND b_id='__membership__'
        AND state='on' ORDER BY updated_at DESC,event_id DESC LIMIT 1
    )
    LEFT JOIN system_folders f ON f.id=json_extract(e.payload,'$.containerId') AND f.deleted_at IS NULL
    UNION ALL SELECT c.node_id,p.folder FROM projected p JOIN system_cards c ON c.parent_card_id=p.id
  )
  UPDATE system_cards AS s SET folder_id=p.folder FROM projected p
  WHERE s.node_id IN (SELECT id FROM affected) AND s.node_id=p.id AND s.folder_id<>p.folder`)
    .run(...args, defaultId);
  return Boolean(result.changes);
}
