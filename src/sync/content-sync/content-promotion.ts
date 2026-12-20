/** 仅本机明确选择提升子卡并删除父卡后，可确认相应的第二个删除头。 */
import type { Repository } from '../../core/model';
import { isDirtyNode, readActiveDescendantIds, readLocalVersionIds } from '../store';
import type { ContentJournal } from './content-journal';
import { isVersionId, makeContentVersion, type ContentVersion } from './content-versions';

export type MovedChild = { nodeId: string; before: string; after: string };
type Decision = { nodeId: string; deletionId: string; headId: string; moved: MovedChild[] };
type Promotion = { ids: string[]; destinations: Record<string, string | null>; syncChoice?: Decision };
const key = (id: string) => `trashPromotedChildren:${id}` as const;
type PromotionReader = { getSetting(name: ReturnType<typeof key>): unknown };

function promotion(db: PromotionReader, id: string) {
  const saved = db.getSetting(key(id)) as Promotion | null;
  if (!saved || !Array.isArray(saved.ids) || !saved.ids.length || !saved.destinations) return null;
  if (new Set(saved.ids).size !== saved.ids.length) return null;
  return saved;
}

// 复用回收站本机提升记录。恢复或彻底清除父卡时，裁决凭据随它一并退出。
export function removeWithChildren(
  db: PromotionReader &
    Pick<Repository, 'remove'> & { setSetting(name: ReturnType<typeof key>, data: Promotion): void },
  deletion: ContentVersion,
  ids: string[],
  capture: (id: string) => ContentVersion | null,
) {
  const { nodeId } = deletion;
  const before = new Map(ids.map(id => [id, capture(id)]));
  const removal = db.remove(nodeId, 'single');
  const after = new Map(ids.map(id => [id, capture(id)]));
  if (!removal || typeof removal !== 'object' || !('children' in removal) || removal.children !== ids.length)
    return removal;
  const record = promotion(db, nodeId);
  if (!record || record.ids.length !== ids.length || deletion.value || deletion.parents.length !== 1) return removal;
  const moved: MovedChild[] = [];
  for (const id of [...record.ids].sort()) {
    const prior = before.get(id);
    const current = after.get(id);
    if (
      !prior?.value ||
      prior.value.parentId !== nodeId ||
      !current?.value ||
      current.value.parentId !== record.destinations[id] ||
      current.value.parentId === nodeId ||
      current.parents.length !== 1 ||
      current.parents[0] !== prior.id
    )
      return removal;
    moved.push({ nodeId: id, before: prior.id, after: current.id });
  }
  const headId = makeContentVersion(nodeId, [deletion.id], null).id;
  db.setSetting(key(nodeId), { ...record, syncChoice: { nodeId, deletionId: deletion.id, headId, moved } });
  return removal;
}

type ReceiptReader = PromotionReader &
  Pick<Repository, 'getNode'> &
  Parameters<typeof isDirtyNode>[0] &
  Parameters<typeof readLocalVersionIds>[0];

export function confirmedChildren(
  db: ReceiptReader,
  journal: Pick<ContentJournal, 'inspect' | 'readVersions'>,
  deletion: ContentVersion,
  head: ContentVersion,
): MovedChild[] | null {
  const { nodeId } = deletion;
  const local = readLocalVersionIds(db, nodeId);
  if (local?.version_id !== head.id || local.applied_version_id !== head.id) return null;
  const record = promotion(db, nodeId);
  const proof = record?.syncChoice;
  if (
    !record ||
    !proof ||
    proof.nodeId !== nodeId ||
    proof.deletionId !== deletion.id ||
    proof.headId !== head.id ||
    !Array.isArray(proof.moved) ||
    proof.moved.length !== record.ids.length
  )
    return null;
  const remaining = new Set(record.ids);
  const moved: MovedChild[] = [];
  for (const entry of proof.moved) {
    if (!entry || !remaining.delete(entry.nodeId) || !isVersionId(entry.before) || !isVersionId(entry.after))
      return null;
    const { nodeId: id, before, after } = entry;
    if (isDirtyNode(db, id) || readLocalVersionIds(db, id)?.version_id !== after) return null;
    const child = db.getNode(id);
    if (!child || child.parentId === nodeId || child.parentId !== record.destinations[id]) return null;
    const { heads, missing } = journal.inspect(id);
    const [prior] = journal.readVersions([before]);
    const [current] = heads;
    if (
      missing.length ||
      heads.length !== 1 ||
      current.id !== after ||
      !current.value ||
      current.value.parentId !== child.parentId ||
      current.parents.length !== 1 ||
      current.parents[0] !== before ||
      prior?.nodeId !== id ||
      prior.value?.parentId !== nodeId
    )
      return null;
    moved.push({ nodeId: id, before, after });
  }
  return moved;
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
  return choice === 'delete-subtree'
    ? removeBranchWithChildren(db, deletion.nodeId, id => void capture(id))
    : removeWithChildren(db, deletion, ids, capture);
}
