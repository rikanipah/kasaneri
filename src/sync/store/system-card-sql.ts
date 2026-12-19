/** 体系树中提取卡的直属父边校验、文件夹可用性与整支归属投影。 */
import type { ReadStatement, SelectReader, WriteStatement } from './ops-sql';

/** 文件夹删除至恢复之间的归属不能因接收顺序不同而生效。 */
const systemFolderAvailable = <I extends string, A extends string>(id: I, at: A) =>
  `(SELECT c.state FROM memory_events c
  WHERE c.scope='system_folder' AND c.a_id=${id} AND c.b_id='__container__' AND c.updated_at<=${at}
  ORDER BY c.updated_at DESC,c.event_id DESC LIMIT 1) IS NOT 'off'` as const;

const systemFolderExistsSql = `SELECT 1 FROM system_folders f WHERE f.id=? AND f.deleted_at IS NULL
      AND ${systemFolderAvailable('f.id', '?')}` as const;
export function systemFolderExists(
  db: SelectReader<typeof systemFolderExistsSql, 'get'>,
  containerId: string,
  at: number,
): boolean {
  return Boolean(db.query(systemFolderExistsSql).get(containerId, at));
}

const hasParentNodeSql = 'SELECT 1 FROM nodes WHERE id=?';
export function hasParentNode(db: SelectReader<typeof hasParentNodeSql, 'get'>, id: string): boolean {
  return Boolean(db.query(hasParentNodeSql).get(id));
}

const latestSystemParentIdSql = `SELECT state,b_id FROM memory_events WHERE scope='system_card_parent' AND a_id=?
    ORDER BY updated_at DESC,event_id DESC LIMIT 1`;
export function latestSystemParentId(
  db: SelectReader<typeof latestSystemParentIdSql, 'get'>,
  childId: string,
): string | null {
  const edge = db.query(latestSystemParentIdSql).get(childId);
  return edge?.state === 'on' ? String(edge.b_id) : null;
}

/** 直属边与迟到卡共用祖先校验，不允许接入自身或已成环的链。 */
const systemParentFolderSql = `WITH RECURSIVE chain(id) AS (
      SELECT ? UNION SELECT c.parent_card_id FROM chain p JOIN system_cards c ON c.node_id=p.id
      WHERE c.parent_card_id IS NOT NULL
    ) SELECT s.folder_id FROM system_cards s JOIN nodes n ON n.id=s.node_id
    WHERE s.node_id=? AND n.kind='material' AND n.deleted_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM chain WHERE id=?)
      AND EXISTS (SELECT 1 FROM chain p JOIN system_cards c ON c.node_id=p.id WHERE c.parent_card_id IS NULL)`;
export function systemParentFolder(
  db: ReadStatement<typeof systemParentFolderSql, 'get'>,
  childId: string,
  parentId: string,
): string | null {
  const row = db.query(systemParentFolderSql).get(parentId, parentId, childId);
  return row ? String(row.folder_id) : null;
}

export function writeSystemCardParent(
  db: WriteStatement<'UPDATE system_cards SET parent_card_id=? WHERE node_id=?'>,
  childId: string,
  parentId: string | null,
): void {
  db.query('UPDATE system_cards SET parent_card_id=? WHERE node_id=?').run(parentId, childId);
}

const projectionSql = (restoreFolders: boolean) => {
  const restored = restoreFolders
    ? `UNION SELECT e.a_id FROM memory_events e
    WHERE e.scope='system_card' AND e.b_id='__membership__' AND e.state='on'
      AND json_extract(e.payload,'$.containerId') IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM memory_events newer WHERE newer.scope=e.scope AND newer.a_id=e.a_id
        AND newer.b_id=e.b_id AND (newer.updated_at,newer.event_id)>(e.updated_at,e.event_id))`
    : '';
  return `WITH RECURSIVE affected(id) AS (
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
  WHERE s.node_id IN (SELECT id FROM affected) AND s.node_id=p.id AND s.folder_id<>p.folder` as const;
};

/** 只沿本批命中的分支向下投影；直属父边生效时继承其分类，断边后按本卡胜出的归属恢复。 */
export function projectSystemFolders(
  db: WriteStatement<ReturnType<typeof projectionSql>>,
  cards: ReadonlySet<string>,
  folders: ReadonlySet<string>,
  defaultId: string,
): boolean {
  if (!cards.size && !folders.size) return false;
  const args = [JSON.stringify([...cards])];
  if (folders.size) args.push(JSON.stringify([...folders]));
  const result = db.query(projectionSql(folders.size > 0)).run(...args, defaultId);
  return Boolean(result.changes);
}
