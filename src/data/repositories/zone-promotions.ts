/** 单级取消分类时只上提直接子项，撤销只恢复仍在上提位置的分类。调用者持有事务。 */
import { moveContainerName, type NameUndo } from './container-name';
import { t } from '../../core/i18n';
import type { ZoneContainerRemoval } from '../../core/model';
import type { SqlCore } from '../connection';
import { recordMemoryEvent } from '../../sync/op-reducers';
import type { Positioned, ZoneTables } from './zone-container-queries';

export function recordContainer(sql: SqlCore, zone: ZoneTables, id: string, at: number): void {
  const payload = sql.query(`SELECT title,parent_id AS parentId,position FROM ${zone.containers} WHERE id=?`).get(id)!;
  recordMemoryEvent(sql, { scope: zone.containerScope, a: id, b: '__container__', state: 'on', payload }, at);
}

export function promoteChildren(sql: SqlCore, tables: ZoneTables, id: string, parentId: string | null) {
  const promoted: string[] = [];
  const promotedNames: Record<string, NameUndo> = Object.create(null);
  const children = sql
    .query(`SELECT id,title FROM ${tables.containers} WHERE parent_id=? AND deleted_at IS NULL ORDER BY position,id`)
    .all(id);
  const move = sql.query(`UPDATE ${tables.containers} SET parent_id=?,updated_at=? WHERE id=?`);
  const at = Date.now();
  for (const row of children) {
    const child = String(row.id);
    const renamed = moveContainerName(
      sql,
      tables.containers,
      { id: child, title: String(row.title), parentId: id },
      parentId,
      undefined,
      true,
    );
    if (renamed) promotedNames[child] = renamed;
    move.run(parentId, at, child);
    recordContainer(sql, tables, child, at);
    promoted.push(child);
  }
  return { ...(promoted.length ? { promoted } : {}), ...(Object.keys(promotedNames).length ? { promotedNames } : {}) };
}
export function restorePromoted(sql: SqlCore, tables: ZoneTables, snapshot: ZoneContainerRemoval, now: number) {
  if (snapshot.promoted?.length) {
    if (!Array.isArray(snapshot.promoted) || snapshot.containers.length !== 1) throw Error(t('无效请求。'));
    const root = snapshot.containers[0];
    const parent = sql.query(`SELECT parent_id FROM ${tables.containers} WHERE id=?`).get(root.id)!.parent_id;
    const update = sql.query(
      `UPDATE ${tables.containers} SET parent_id=?,updated_at=? WHERE id=? AND parent_id IS ? AND deleted_at IS NULL`,
    );
    for (const child of snapshot.promoted) {
      if (!tables.isContainerId(child) || child === tables.defaultId) throw Error(t('无效请求。'));
      const current = sql.query(`SELECT title FROM ${tables.containers} WHERE id=?`).get(child);
      if (!current) throw Error(t('目标位置不存在。'));
      moveContainerName(
        sql,
        tables.containers,
        { id: child, title: String(current.title), parentId: root.parentId },
        root.id,
        snapshot.promotedNames?.[child],
      );
      if (child === root.id || !update.run(root.id, now, child, parent).changes) throw Error(t('目标位置不存在。'));
      recordContainer(sql, tables, child, now);
    }
  }
}

/** 调用方已校验目标和防环，按同父顺序写入并记录最新名称。 */
export function placeContainer(
  sql: SqlCore,
  tables: ZoneTables,
  node: Positioned & { parentId: string | null },
  parentId: string | null,
  peerId: string | undefined,
  after: boolean,
) {
  const { id } = node;
  const siblings = sql
    .query(`SELECT id,position FROM ${tables.containers}
        WHERE parent_id IS ? AND deleted_at IS NULL ORDER BY position,id`)
    .all(parentId) as Positioned[];
  const ordered = siblings.filter(sibling => sibling.id !== id && sibling.id !== tables.defaultId);
  let index = ordered.length;
  if (peerId === tables.defaultId && parentId === null) index = 0;
  else if (peerId !== undefined) {
    const peer = ordered.findIndex(sibling => sibling.id === peerId);
    if (peer < 0) throw Error(t('目标位置不存在。'));
    index = peer + Number(after);
  }

  ordered.splice(index, 0, node);
  const write = sql.query(`UPDATE ${tables.containers} SET parent_id=?,position=?,updated_at=? WHERE id=?`);
  const now = Date.now();
  ordered.forEach((sibling, position) => {
    if (sibling.position === position && (sibling.id !== id || node.parentId === parentId)) return;
    write.run(parentId, position, now, sibling.id);
    recordContainer(sql, tables, sibling.id, now);
  });
}
