/** 仅本机明确选择提升子卡并删除父卡后，可确认相应的第二个删除头。 */
import { callRustDomain } from '../../core/rust-core';
import type { Repository } from '../../core/model';
import { isDirtyNode, readActiveDescendantIds, readLocalVersionIds } from '../store';
import type { ContentJournal } from './content-journal';
import type { ContentVersion } from './content-versions';

export type MovedChild = { nodeId: string; before: string; after: string };
type Decision = { nodeId: string; deletionId: string; headId: string; moved: MovedChild[] };
type Promotion = { ids: string[]; destinations: Record<string, string | null>; syncChoice?: Decision };
const key = (id: string) => `trashPromotedChildren:${id}` as const;
type PromotionReader = { getSetting(name: ReturnType<typeof key>): unknown };

// 复用回收站本机提升记录。恢复或彻底清除父卡时，裁决凭据随它一并退出。
export function removeWithChildren(
  db: PromotionReader &
    Pick<Repository, 'remove'> & { setSetting(name: ReturnType<typeof key>, data: Promotion): void },
  deletion: ContentVersion,
  ids: string[],
  capture: (id: string) => ContentVersion | null,
) {
  const { nodeId } = deletion;
  const before = ids.map(id => ({ id, version: capture(id) }));
  const removal = db.remove(nodeId, 'single');
  const after = ids.map(id => ({ id, version: capture(id) }));
  if (!removal || typeof removal !== 'object' || !('children' in removal)) return removal;
  const saved = db.getSetting(key(nodeId)) ?? null;
  const { syncChoice } = callRustDomain<{ syncChoice: Decision | null }>('planContentPromotionRemove', {
    nodeId,
    deletion,
    ids,
    removedChildren: removal.children,
    saved,
    before,
    after,
  });
  if (syncChoice) db.setSetting(key(nodeId), { ...(saved as Promotion), syncChoice });
  return removal;
}

type ReceiptReader = PromotionReader &
  Pick<Repository, 'getNode'> &
  Parameters<typeof isDirtyNode>[0] &
  Parameters<typeof readLocalVersionIds>[0];

type ConfirmPlan = { ok: false } | { ok: true; entries: MovedChild[] };

export function confirmedChildren(
  db: ReceiptReader,
  journal: Pick<ContentJournal, 'inspect' | 'readVersions'>,
  deletion: ContentVersion,
  head: ContentVersion,
): MovedChild[] | null {
  const { nodeId } = deletion;
  const local = readLocalVersionIds(db, nodeId) ?? null;
  const saved = db.getSetting(key(nodeId)) ?? null;
  const plan = callRustDomain<ConfirmPlan>('planContentPromotionConfirmPlan', {
    nodeId,
    deletion,
    head,
    local,
    saved,
  });
  if (!plan.ok) return null;
  const entries = plan.entries.map(entry => {
    const child = db.getNode(entry.nodeId);
    return {
      nodeId: entry.nodeId,
      before: entry.before,
      after: entry.after,
      dirty: isDirtyNode(db, entry.nodeId),
      localChild: readLocalVersionIds(db, entry.nodeId) ?? null,
      child: child ? { parentId: child.parentId } : null,
      inspect: journal.inspect(entry.nodeId),
      prior: journal.readVersions([entry.before])[0] ?? null,
    };
  });
  return callRustDomain<{ moved: MovedChild[] | null }>('planContentPromotionConfirmCheck', {
    nodeId,
    saved,
    entries,
  }).moved;
}

/** 连同所有未删除后代一并移入垃圾桶，并为各后代补写删除内容版本。 */
export function removeBranchWithChildren(
  db: Parameters<typeof readActiveDescendantIds>[0] & Pick<Repository, 'remove'>,
  nodeId: string,
  capture: (id: string) => void,
) {
  const descendants = readActiveDescendantIds(db, nodeId);
  const removal = db.remove(nodeId, 'branch');
  for (const id of descendants) capture(id);
  return removal;
}

/** 按结构冲突裁决执行父卡删除（提升子卡或连同子卡删除）。 */
export function removeStructureTarget(
  db: Parameters<typeof removeWithChildren>[0] & Parameters<typeof readActiveDescendantIds>[0],
  deletion: ContentVersion,
  ids: string[],
  choice: 'incoming' | 'delete-subtree',
  capture: (id: string) => ContentVersion | null,
) {
  const { mode } = callRustDomain<{ mode: 'branch' | 'children' }>('planContentPromotionTarget', { choice });
  return mode === 'branch'
    ? removeBranchWithChildren(db, deletion.nodeId, id => void capture(id))
    : removeWithChildren(db, deletion, ids, capture);
}
