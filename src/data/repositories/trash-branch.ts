/** 共享库删除只接受完整的活动子树，重试必须仍是同一批删除。 */
import type { Repository } from '../database';
import { t } from '../../core/i18n';

export function deleteBranch(
  db: Pick<Repository, 'transaction' | 'query'>,
  selection: string | string[],
  guard: { verify(ids: string[], retry: boolean): void; publish(ids: string[]): void },
  remove: (root: string, writes: Array<() => void>) => void,
  get: (root: string) => ReturnType<Repository['trashGet']>,
) {
  const writes: Array<() => void> = [];
  const result = db.transaction(() => {
    const invalid = () => Error(t('收到无效的卡片版本。'));
    const roots = typeof selection === 'string' ? [selection] : selection;
    if (!roots.length || new Set(roots).size !== roots.length) throw invalid();
    const groups = roots.map(root => {
      if (!root || root === 'folder:unfiled') throw invalid();
      const previous = get(root);
      const children = db
        .query(`SELECT node_id,deleted_at FROM trash WHERE parent_id=? AND restored_at IS NULL AND purged_at IS NULL`)
        .all(root) as { node_id: string; deleted_at: number }[];
      if (previous) {
        if (children.some(child => child.deleted_at !== previous.deletedAt)) throw invalid();
        const ids = [root, ...children.map(child => child.node_id)];
        return { root, ids, retry: true };
      }
      if (children.length) throw invalid();
      const rows = db
        .query(`WITH RECURSIVE tree(id) AS (
 SELECT id FROM nodes WHERE id=? AND deleted_at IS NULL
 UNION SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id WHERE n.deleted_at IS NULL)
 SELECT tree.id, n.kind, EXISTS(SELECT 1 FROM node_tags WHERE node_id=tree.id AND tag='hold') AS held
 FROM tree JOIN nodes n ON tree.id=n.id`)
        .all(root) as { id: string; kind: string; held: number }[];
      if (!rows.length || rows.some(row => row.held || !['topic', 'cloze', 'folder'].includes(row.kind)))
        throw invalid();
      return { root, ids: rows.map(row => row.id), retry: false };
    });
    // 全部子树先核对后删除。重叠选择及部分已删除的请求不能变成另一次删除。
    const ids = groups.flatMap(group => group.ids);
    const retry = groups[0].retry;
    if (new Set(ids).size !== ids.length || groups.some(group => group.retry !== retry)) throw invalid();
    guard.verify(ids, retry);
    if (!retry) {
      for (const root of roots) remove(root, writes);
      guard.publish(ids);
    }
    const branches = groups.map(({ root, ids }) => ({ root, count: ids.length, deletedAt: get(root)!.deletedAt }));
    if (typeof selection === 'string')
      return { deleted: selection, count: ids.length, deletedAt: branches[0].deletedAt };
    return { branches, count: ids.length };
  });
  // 版本提交失败时不得在磁盘留下回收站副本。
  for (const write of writes) write();
  return result;
}
