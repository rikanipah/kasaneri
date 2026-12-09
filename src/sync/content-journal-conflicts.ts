/** 内容同步结构冲突判定与预览构建。 */
import { t } from '../core/i18n';
import type { NodeKind, SyncStructureConflict, SyncStructureNodeRef, SyncStructurePreview } from '../core/model';
import type { Repository } from '../data/database';
import type { CardContent, ContentVersion } from './content-versions';

export interface StructureConflictContext {
  repository: Repository;
  wasPurged: (nodeId: string) => boolean;
  placement: (
    nodeId: string,
    value: CardContent,
    storedKind?: NodeKind,
  ) => { status: 'pending'; reason: string; ids?: string[] } | { parentId?: string | null; folderId: string | null };
}

export function buildStructureConflict(
  ctx: StructureConflictContext,
  head: ContentVersion,
): SyncStructureConflict | null {
  const { nodeId, value } = head;
  const current = ctx.repository.getNode(nodeId);
  const toRef = (node: { id: string; title: string; kind?: NodeKind }): SyncStructureNodeRef => ({
    id: node.id,
    title: node.title,
    kind: node.kind,
  });
  const localAncestors = current?.parentId ? ctx.repository.path(current.parentId).map(toRef) : [];
  const localNode = current ? toRef(current) : null;
  const localChildren = current?.hasChildren
    ? (
        ctx.repository
          .query('SELECT id,title,kind FROM nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY position,id')
          .all(nodeId) as Array<{ id: string; title: string; kind: NodeKind }>
      ).map(row => ({ id: String(row.id), title: String(row.title), kind: row.kind }))
    : [];
  const item = {
    kind: 'structure' as const,
    nodeId,
    headId: head.id,
    title: current?.title ?? value?.title ?? '',
    canKeepLocal: !!current,
  };
  if (!value) {
    if (!current?.hasChildren || nodeId === 'folder:unfiled') return null;
    const destinations: NonNullable<SyncStructurePreview['promotePreview']>['destinations'] = [];
    if (current.parentId !== null) {
      const target = localAncestors.at(-1) ?? { id: current.parentId, title: current.parentId };
      destinations.push({ target, children: localChildren });
    } else {
      const folderChildren = localChildren.filter(child => child.kind === 'folder');
      const cardChildren = localChildren.filter(child => child.kind !== 'folder');
      if (folderChildren.length) destinations.push({ target: null, children: folderChildren });
      if (cardChildren.length) {
        const unfiled = ctx.repository.getNode('folder:unfiled');
        const target: SyncStructureNodeRef = unfiled
          ? toRef(unfiled)
          : { id: 'folder:unfiled', title: t('默认'), kind: 'folder' };
        destinations.push({ target, children: cardChildren });
      }
    }
    const preview: SyncStructurePreview = {
      local: { ancestors: localAncestors, node: localNode, children: localChildren },
      incoming: { action: 'delete', node: null, targetAncestors: [], targetParentId: null },
      promotePreview: { destinations },
    };
    return {
      ...item,
      reason: 'children',
      ids: localChildren.map(child => child.id),
      blockingCards: localChildren.map(child => ({ id: child.id, title: child.title })),
      preview,
    };
  }
  const stored = current ?? ctx.repository.getNode(nodeId, true);
  const purged = !stored && ctx.wasPurged(nodeId);
  const placement = ctx.placement(nodeId, value, stored?.kind);
  const reason = purged ? 'restore' : 'status' in placement ? placement.reason : null;
  if (reason !== 'restore' && reason !== 'cycle' && reason !== 'structure') return null;
  const targetPath = value.parentId ? ctx.repository.path(value.parentId).map(toRef) : [];
  const targetAncestors = value.parentId
    ? targetPath.length
      ? targetPath
      : [{ id: value.parentId, title: value.parentId }]
    : [];
  const preview: SyncStructurePreview = {
    local: { ancestors: localAncestors, node: localNode, children: localChildren },
    incoming: {
      action: 'update',
      node: { id: nodeId, title: value.title, kind: value.kind },
      targetAncestors,
      targetParentId: value.parentId,
    },
  };
  return {
    ...item,
    reason,
    ids: 'reason' in placement && placement.reason === 'cycle' ? (placement.ids ?? []) : [],
    preview,
  };
}
