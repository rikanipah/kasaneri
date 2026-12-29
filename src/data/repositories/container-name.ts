/** 仅查询目标父级的同类存活容器，按共享命名规则顺延，卡片不参与判重。 */
import { isZoneNameUndo, type ZoneNameUndo } from '../../core/zone-name-undo';
import { callRustDomain } from '../../core/rust-core';
import { ftsIndexSync } from '../fts-sync';
import type { SqlCore } from '../connection';
import type { ZoneTables } from './zone-container-queries';

/** 薄适配：把已占用名称交给共享 Rust 编号，规则与三区容器、设备一致。 */
export function uniqueName(desired: string, existing: Iterable<string>): string {
  return callRustDomain<string>('uniqueName', { desired, existing: [...existing] });
}

export function containerName(
  sql: Pick<SqlCore, 'query'>,
  table: 'nodes' | ZoneTables['containers'],
  parentId: string | null,
  desired: string,
  except?: string,
  leaving?: readonly string[],
): string {
  const folder = table === 'nodes' ? " AND kind='folder'" : '';
  // 上提或还原时，同一事务内即将离开目标层的对象不占用名称。
  const moving = leaving?.length ? ' AND id NOT IN (SELECT value FROM json_each(?))' : '';
  const scope = `FROM ${table} WHERE deleted_at IS NULL AND parent_id IS ? AND id IS NOT ?${folder}${moving}`;
  const args = [parentId, except ?? null, ...(moving ? [JSON.stringify(leaving)] : [])];
  const trimmed = desired.trim();
  if (!sql.query(`SELECT 1 ${scope} AND title=? LIMIT 1`).get(...args, trimmed)) return trimmed;
  const rows = sql.query(`SELECT title ${scope}`).all(...args);
  return uniqueName(
    desired,
    rows.map(row => String(row.title)),
  );
}

export type NameUndo = ZoneNameUndo;

/** 在移动事务中调用。后续手动改过名称时保留当前名，在返回位置重新判重。 */
export function moveContainerName(
  sql: Pick<SqlCore, 'query'>,
  table: 'nodes' | ZoneTables['containers'],
  node: { id: string; title: string; parentId: string | null },
  parentId: string | null,
  undo?: NameUndo,
  removingParent = false,
): NameUndo | undefined {
  if (node.parentId === parentId) return;
  const desired = isZoneNameUndo(undo) && undo.afterTitle === node.title ? undo.beforeTitle : node.title;
  const title = containerName(sql, table, parentId, desired, removingParent ? (node.parentId ?? undefined) : node.id);
  if (title === node.title) return;
  sql.query(`UPDATE ${table} SET title=? WHERE id=?`).run(title, node.id);
  if (table === 'nodes') ftsIndexSync(sql, node.id);
  return { beforeTitle: node.title, afterTitle: title };
}
