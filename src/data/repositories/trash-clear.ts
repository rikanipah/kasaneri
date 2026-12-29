/** 待办默认文件夹与附属「日记」「恢复」的清空、定位与批次记录辅助。 */
import type { Material } from '../../core/model';
import type { PromotedChildren } from './trash-promotion';
import { isAttachedDefaultFolderTitle } from '../../core/default-containers';
import { t } from '../../core/i18n';
import type { Repository } from '../database';

type ClearRepository = Pick<
  Repository,
  'query' | 'transaction' | 'getNode' | 'ensureDefaultFolder' | 'create' | 'setSetting'
>;
type TrashWriter = (id: string, parentId: string | null, stamp: number) => void;

export interface ClearFolderResult {
  cleared: number;
  deletedAt: number | null;
}

export interface ClearBatchMarker {
  rootId: string;
  stamp: number;
}

export const clearBatchKey = (id: string) => 'trashClearBatch:' + id;

export function readClearBatch(raw: unknown): ClearBatchMarker | null {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const { rootId, stamp } = value as { rootId?: unknown; stamp?: unknown };
  if (typeof rootId !== 'string' || !rootId) return null;
  if (typeof stamp !== 'number' || !Number.isSafeInteger(stamp) || stamp < 0) return null;
  return { rootId, stamp };
}

export function attachedDefaultFolder(
  repository: Pick<Repository, 'query'>,
  id: string,
): { id: string; title: string } | null {
  const row = repository
    .query(
      "SELECT id,title FROM nodes WHERE id=? AND kind='folder' AND parent_id='folder:unfiled' AND deleted_at IS NULL",
    )
    .get(id) as { id?: string; title?: string } | undefined;
  return row?.id && isAttachedDefaultFolderTitle(String(row.title))
    ? { id: String(row.id), title: String(row.title) }
    : null;
}

export function pendingBatchCount(repository: Pick<Repository, 'query'>, rootId: string): number {
  const rows = repository
    .query(
      `SELECT t.deleted_at AS deletedAt,s.value AS marker FROM trash t
      JOIN settings s ON s.key='trashClearBatch:'||t.node_id
      WHERE t.parent_id=? AND t.node_id<>? AND t.restored_at IS NULL AND t.purged_at IS NULL`,
    )
    .all(rootId, rootId) as Array<{ deletedAt: number; marker: unknown }>;
  return rows.filter(row => {
    const batch = readClearBatch(row.marker);
    return batch !== null && batch.rootId === rootId && batch.stamp === Number(row.deletedAt);
  }).length;
}

export function ensureAttachedFolder(repository: ClearRepository, title: string): string {
  const parent = repository.ensureDefaultFolder();
  const existing = repository
    .query(
      "SELECT id FROM nodes WHERE parent_id=? AND kind='folder' AND title=? AND deleted_at IS NULL ORDER BY position,id LIMIT 1",
    )
    .get(parent, title) as { id?: string } | undefined;
  if (existing?.id) return String(existing.id);
  return repository.create({ kind: 'folder', parentId: parent, title }).node.id;
}

export function clearDefaultFolder(
  repository: ClearRepository,
  id: string,
  softDelete: (id: string) => void,
  recordTrash: TrashWriter,
): ClearFolderResult {
  return repository.transaction(() => {
    const node = repository.getNode(id);
    if (!node || node.kind !== 'folder') throw Error(t('目标位置不存在。'));
    const isDefault = id === 'folder:unfiled';
    if (!isDefault && !attachedDefaultFolder(repository, id))
      throw Error(t('只有默认文件夹和「日记」「恢复」可以清空。'));
    if (isDefault) for (const title of ['日记', '恢复']) ensureAttachedFolder(repository, title);
    const descendants = isDefault
      ? repository
          .query(`WITH RECURSIVE tree(id) AS (
            SELECT id FROM nodes WHERE parent_id='folder:unfiled' AND deleted_at IS NULL
            UNION ALL SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id WHERE n.deleted_at IS NULL)
          SELECT id FROM tree WHERE id NOT IN (
            SELECT id FROM nodes WHERE parent_id='folder:unfiled' AND kind='folder' AND deleted_at IS NULL
              AND title IN ('日记','恢复'))`)
          .all()
      : repository
          .query(`WITH RECURSIVE tree(id) AS (
            SELECT id FROM nodes WHERE parent_id=? AND deleted_at IS NULL
            UNION ALL SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id WHERE n.deleted_at IS NULL)
          SELECT id FROM tree`)
          .all(id);
    if (!descendants.length) return { cleared: 0, deletedAt: null };
    const previous = repository.query('SELECT deleted_at FROM trash WHERE node_id=?').get(id) as
      | { deleted_at?: number }
      | undefined;
    const stamp = Math.max(Date.now(), Number(previous?.deleted_at ?? -1) + 1);
    for (const item of descendants as Array<{ id: string }>) {
      const childId = String(item.id);
      softDelete(childId);
      recordTrash(childId, id, stamp);
      repository.setSetting(clearBatchKey(childId), { rootId: id, stamp } satisfies ClearBatchMarker);
    }
    recordTrash(id, node.parentId, stamp);
    repository.setSetting(clearBatchKey(id), { rootId: id, stamp } satisfies ClearBatchMarker);
    return { cleared: descendants.length, deletedAt: stamp };
  });
}

export function trashList(repository: Pick<Repository, 'query'>, limit: number) {
  const rows = repository
    .query(`SELECT t.node_id AS nodeId,t.deleted_at AS deletedAt,t.parent_id AS parentId,t.kind,t.title,
        n.content,n.answer,COALESCE(p.title,?) AS parentTitle,
        (SELECT count(*) FROM trash WHERE parent_id=t.node_id AND restored_at IS NULL AND purged_at IS NULL) AS childCount,
        b.value AS batchMarker
      FROM trash t JOIN nodes n ON n.id=t.node_id LEFT JOIN nodes p ON p.id=t.parent_id
      LEFT JOIN settings b ON b.key='trashClearBatch:'||t.node_id
      WHERE t.restored_at IS NULL AND t.purged_at IS NULL AND n.deleted_at IS NOT NULL
      ORDER BY t.deleted_at DESC LIMIT ?`)
    .all(t('未归类'), limit) as Array<{
    nodeId: string;
    deletedAt: number;
    parentId: string | null;
    kind: Material['kind'];
    title: string;
    content: string;
    answer: string;
    parentTitle: string;
    childCount: number;
    batchMarker: unknown;
  }>;
  return rows.map(({ batchMarker, ...item }) => {
    const batch = readClearBatch(batchMarker);
    return batch && batch.rootId === item.parentId && batch.stamp === Number(item.deletedAt)
      ? { ...item, batchRootId: batch.rootId, batchStamp: batch.stamp }
      : item;
  });
}

export function batchEntries(repository: Pick<Repository, 'query'>, rootId: string, stamp?: number) {
  const rows = repository
    .query(`SELECT n.id,n.kind,s.node_id AS snapshotId,s.review AS reviewEnabled,s.reading AS readingEnabled,
        t.deleted_at AS deletedAt,b.value AS batchMarker
      FROM trash t JOIN nodes n ON n.id=t.node_id
      LEFT JOIN sync_content_deleted_schedule s ON s.node_id=t.node_id
      LEFT JOIN settings b ON b.key='trashClearBatch:'||t.node_id
      WHERE t.parent_id=? AND t.restored_at IS NULL AND t.purged_at IS NULL AND t.node_id<>?${stamp === undefined ? '' : ' AND t.deleted_at=?'}`)
    .all(...(stamp === undefined ? [rootId, rootId] : [rootId, rootId, stamp])) as Array<
    { id: string; kind: string; snapshotId: string | null; deletedAt: number; batchMarker: unknown } & Pick<
      PromotedChildren,
      'reviewEnabled' | 'readingEnabled'
    >
  >;
  if (stamp === undefined) return rows;
  return rows.filter(row => {
    const batch = readClearBatch(row.batchMarker);
    return batch !== null && batch.rootId === rootId && batch.stamp === stamp && Number(row.deletedAt) === stamp;
  });
}

/** 桌面按根与删除时间登记成员；旧挂载库仅登记根，后代沿用根的软删时间。 */
export function branchEntries(repository: Pick<Repository, 'query'>, rootId: string, restoring = false) {
  return repository
    .query(`WITH RECURSIVE tree(id,depth) AS (
    SELECT ?,0 UNION ALL SELECT n.id,p.depth+1 FROM tree p JOIN nodes n ON n.parent_id=p.id
    JOIN trash r ON r.node_id=? JOIN nodes base ON base.id=r.node_id
    LEFT JOIN trash t ON t.node_id=n.id AND t.restored_at IS NULL AND t.purged_at IS NULL
    WHERE n.deleted_at IS NOT NULL AND ((t.node_id IS NULL AND n.deleted_at=base.deleted_at)
      OR (t.deleted_at=r.deleted_at AND (t.parent_id=r.node_id OR (t.parent_id=r.parent_id AND EXISTS(
        SELECT 1 FROM settings a JOIN settings b ON b.key='trashClearBatch:'||n.id
        WHERE a.key='trashClearBatch:'||r.node_id AND json_extract(a.value,'$.rootId')=r.parent_id
        AND json_extract(b.value,'$.rootId')=r.parent_id AND json_extract(a.value,'$.stamp')=t.deleted_at
        AND json_extract(b.value,'$.stamp')=t.deleted_at))))))
    , members(id) AS (SELECT id FROM tree WHERE depth>0
      UNION SELECT t.node_id FROM trash t JOIN trash r ON t.parent_id=r.node_id AND t.deleted_at=r.deleted_at
      WHERE ? AND r.node_id=? AND t.node_id<>r.node_id AND t.restored_at IS NULL AND t.purged_at IS NULL)
    SELECT n.id,n.kind,s.node_id AS snapshotId,s.review AS reviewEnabled,s.reading AS readingEnabled FROM members
    JOIN nodes n ON n.id=members.id LEFT JOIN sync_content_deleted_schedule s ON s.node_id=n.id
    WHERE n.deleted_at IS NOT NULL`)
    .all(rootId, rootId, Number(restoring), rootId) as Array<
    { id: string; kind: string; snapshotId: string | null } & Pick<PromotedChildren, 'reviewEnabled' | 'readingEnabled'>
  >;
}

export function detachIndependent(repository: Pick<Repository, 'query'>, ids: string) {
  for (const field of ['parent_id', 'folder_id'] as const)
    repository
      .query(
        `UPDATE nodes SET ${field}=NULL WHERE deleted_at IS NOT NULL AND ${field} IN (SELECT value FROM json_each(?)) AND id NOT IN (SELECT value FROM json_each(?))`,
      )
      .run(ids, ids);
}
