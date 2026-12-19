/** 移除已导出卡片及其可清理文件夹，并清理孤立附件。 */
import { t } from '../../core/i18n';
import type { Repository } from '../database';
import type { StatementSync } from 'node:sqlite';
import { hasTable } from './export-cards';
import { detachTransferredRelations } from './relation-transfer';

const inRemoved = 'SELECT value FROM json_each(?)';
const cleanupTables = [
  'hist.review_log',
  'hist.review_log_node_rollup',
  'hist.reading_log',
  'hist.study_operations',
  'hist.anki_review_log',
  'review_cards',
  'reading_state',
  'creation_undo',
  'node_tags',
  'node_assets',
  'external_links',
  'trash',
] as const;
const childrenSql = `SELECT id, kind, parent_id FROM nodes
         WHERE parent_id IN (${inRemoved}) AND id NOT IN (${inRemoved})`;
const parentSql = 'SELECT id, kind, parent_id, folder_id FROM nodes WHERE id=?';
const reparentSql = 'UPDATE nodes SET parent_id=?, folder_id=? WHERE id=?';
const retainedSql = `WITH RECURSIVE retained(id,folder_id) AS (
          SELECT id,folder_id FROM nodes WHERE id IN (${inRemoved})
          UNION
          SELECT n.id,CASE WHEN n.kind='folder' THEN NULL ELSE COALESCE(r.folder_id,r.id) END
          FROM retained r JOIN nodes n ON n.parent_id=r.id WHERE n.id NOT IN (${inRemoved})
        )
        UPDATE nodes SET folder_id=(SELECT r.folder_id FROM retained r WHERE r.id=nodes.id)
        WHERE id IN (SELECT id FROM retained) AND folder_id IN (${inRemoved})`;
const linksSql = 'SELECT id,parent_id FROM nodes WHERE id IN (SELECT value FROM json_each(?))';
const streamSql = `DELETE FROM sync_op_stream WHERE
      (kind='review' AND event_id IN (SELECT event_id FROM hist.review_log WHERE node_id IN (${inRemoved})))
      OR (kind='reading' AND event_id IN (SELECT event_id FROM hist.reading_log WHERE node_id IN (${inRemoved})))
      OR (kind='study' AND event_id IN (SELECT event_id FROM hist.study_operations WHERE node_id IN (${inRemoved})))`;
const history = (table: (typeof cleanupTables)[number]) =>
  `DELETE FROM ${table} WHERE node_id IN (${inRemoved})` as const;
const decksSql = `DELETE FROM deck_settings WHERE folder_id IN (${inRemoved})`;
const sourceSql = `UPDATE nodes SET source_id=NULL WHERE source_id IN (${inRemoved})`;
const nodeSql = 'DELETE FROM nodes WHERE id=?';
type Cleanup = Pick<Repository, 'transaction' | 'ensureDefaultFolder'> &
  Parameters<typeof hasTable>[0] & {
    readonly trash: { readonly orphanAssets: Pick<Repository['trash']['orphanAssets'], 'capture' | 'finalize'> };
    query(sql: typeof childrenSql): Pick<StatementSync, 'all'>;
    query(sql: typeof parentSql): Pick<StatementSync, 'get'>;
    query(sql: typeof linksSql): Pick<StatementSync, 'iterate'>;
    query(
      sql:
        | typeof reparentSql
        | typeof retainedSql
        | typeof streamSql
        | ReturnType<typeof history>
        | typeof decksSql
        | typeof sourceSql
        | typeof nodeSql,
    ): Pick<StatementSync, 'run'>;
  };

/**
 * 仅在「移除导出」已成功写入目标文件或合并到目标资料库后调用：
 * 将已导出的卡片及显式选中的文件夹从源资料库彻底移除，并清理孤立附件。
 */
export function removeExportedNodes(
  repository: Cleanup,
  relations: Parameters<typeof detachTransferredRelations>[0],
  deleteIndex: (id: string) => void,
  exportedCardIds: string[],
  removableFolderIds: string[],
  beforeRemove?: () => void,
): { removed: number } {
  const removeSet = new Set<string>([
    ...exportedCardIds.filter(id => id && id !== 'folder:unfiled'),
    ...removableFolderIds.filter(id => id && id !== 'folder:unfiled'),
  ]);
  if (removeSet.size === 0) return { removed: 0 };

  const finish = repository.transaction(() => {
    beforeRemove?.();
    const idList = [...removeSet];
    const idsJson = JSON.stringify(idList);

    // 若存在未被选中的子节点挂在即将移除的节点下，先将其提升到最近的存活祖先或默认文件夹
    const orphanedChildren = repository.query(childrenSql).all(idsJson, idsJson) as Array<{
      id: string;
      kind: string;
      parent_id: string | null;
    }>;

    if (orphanedChildren.length > 0) {
      const parentLookup = repository.query(parentSql);
      const findSurvivingParent = (
        startParent: string | null,
        childKind: string,
      ): { parentId: string | null; folderId: string | null } => {
        let cur = startParent;
        const visited = new Set<string>();
        while (cur && removeSet.has(cur) && !visited.has(cur)) {
          visited.add(cur);
          const row = parentLookup.get(cur) as { parent_id?: string | null } | undefined;
          cur = row?.parent_id ? String(row.parent_id) : null;
        }
        if (childKind === 'folder') return { parentId: cur, folderId: null };
        if (!cur) {
          const def = repository.ensureDefaultFolder();
          return { parentId: def, folderId: def };
        }
        const p = parentLookup.get(cur) as { kind?: string; folder_id?: string | null } | undefined;
        const fid = p?.kind === 'folder' ? cur : p?.folder_id ? String(p.folder_id) : repository.ensureDefaultFolder();
        return { parentId: cur, folderId: fid };
      };

      const updParent = repository.query(reparentSql);
      for (const ch of orphanedChildren) {
        const dest = findSurvivingParent(ch.parent_id, ch.kind);
        updParent.run(dest.parentId, dest.folderId, ch.id);
      }
      // 回收站中未导出的整条分支也可能仍引用被移除的目录；保留归档状态，只修正归属。
      repository.query(retainedSql).run(JSON.stringify(orphanedChildren.map(row => row.id)), idsJson, idsJson);
    }

    const queued = repository.trash.orphanAssets.capture(idsJson);
    const parentById = new Map<string, string>();
    const childCounts = new Map<string, number>();
    for (const r of repository.query(linksSql).iterate(idsJson)) {
      const parent = r.parent_id ? String(r.parent_id) : null;
      if (!parent || !removeSet.has(parent)) continue;
      parentById.set(String(r.id), parent);
      childCounts.set(parent, (childCounts.get(parent) ?? 0) + 1);
    }

    // 同一事件可同时出现在事实表与撤销快照中。删日志前先清理对应游标，不改其他事件的顺序。
    repository.query(streamSql).run(idsJson, idsJson, idsJson);
    for (const table of cleanupTables) repository.query(history(table)).run(idsJson);
    detachTransferredRelations(relations, idsJson);
    if (hasTable(repository, 'deck_settings')) {
      repository.query(decksSql).run(idsJson);
    }
    repository.query(sourceSql).run(idsJson);

    // 以待删子节点数倒排，叶到根只遍历一次，深链不依赖调用栈。
    const deleteOrder = idList.filter(id => !childCounts.has(id));
    for (const id of deleteOrder) {
      const parent = parentById.get(id);
      if (!parent) continue;
      const count = childCounts.get(parent);
      if (!count) throw Error(t('目录包含循环关系。'));
      const remaining = count - 1;
      childCounts.set(parent, remaining);
      if (!remaining) deleteOrder.push(parent);
    }
    if (deleteOrder.length !== idList.length) throw Error(t('目录包含循环关系。'));
    const delNode = repository.query(nodeSql);
    for (const id of deleteOrder) {
      deleteIndex(id);
      delNode.run(id);
    }

    return queued ? repository.trash.orphanAssets.finalize() : undefined;
  });
  finish?.();

  return { removed: exportedCardIds.length };
}
