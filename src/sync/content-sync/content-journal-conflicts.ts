/** 内容同步结构冲突判定与预览构建。 */
import { t } from '../../core/i18n';
import type { NodeKind, SyncStructureConflict, SyncStructureNodeRef, SyncStructurePreview } from '../../core/model';
import type { Repository, TreeNode } from '../../core/model';
import { inspectDeletionHistory } from './content-deletion';
import type { CardContent, ContentVersion } from './content-versions';

type PlacementResult =
  | { status: 'pending'; reason: string; ids?: string[] }
  | { parentId?: string | null; folderId: string | null };

type PreviewNode = Readonly<Pick<TreeNode, 'id' | 'title' | 'kind' | 'parentId' | 'hasChildren'>>;

type DeletionGuardStore = Parameters<typeof inspectDeletionHistory>[0] & {
  readonly getSetting: (key: `syncDeletionGuard:${string}`) => unknown;
};

type StructureConflictRepository = {
  readonly getNode: (id: string, includeDeleted?: boolean) => PreviewNode | null;
  readonly path: (id: string) => readonly Pick<PreviewNode, 'id' | 'title' | 'kind'>[];
  readonly sync: Readonly<Pick<Repository['sync'], 'listLocalChildrenRefs'>>;
  readonly getSetting?: (key: `syncDeletionGuard:${string}`) => unknown;
  readonly query?: DeletionGuardStore['query'];
};

export interface StructureConflictContext {
  readonly repository: StructureConflictRepository;
  wasPurged: (nodeId: string) => boolean;
  placement: (nodeId: string, value: CardContent, storedKind?: NodeKind) => PlacementResult;
}

function hasDeletionGuardReader(
  repository: StructureConflictRepository,
): repository is StructureConflictRepository & DeletionGuardStore {
  return typeof repository.getSetting === 'function' && typeof repository.query === 'function';
}

function isBlockedDeletionGuard(repository: StructureConflictRepository, nodeId: string, headId: string): boolean {
  if (!hasDeletionGuardReader(repository)) return false;
  const guard = repository.getSetting(`syncDeletionGuard:${nodeId}`) as { head?: unknown; digest?: unknown } | null;
  return Boolean(guard && guard.head === headId && inspectDeletionHistory(repository, nodeId, guard.digest) !== 'ok');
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
  const localChildren = current?.hasChildren ? ctx.repository.sync.listLocalChildrenRefs(nodeId) : [];
  const item = {
    kind: 'structure' as const,
    nodeId,
    headId: head.id,
    title: current?.title ?? value?.title ?? '',
    canKeepLocal: !!current,
  };
  if (!value) {
    if (!current || nodeId === 'folder:unfiled') return null;
    if (isBlockedDeletionGuard(ctx.repository, nodeId, head.id)) {
      const preview: SyncStructurePreview = {
        local: { ancestors: localAncestors, node: localNode, children: localChildren },
        incoming: { action: 'delete', node: null, targetAncestors: [], targetParentId: null },
      };
      return {
        ...item,
        reason: 'structure',
        ids: [],
        preview,
      };
    }
    if (!current.hasChildren) return null;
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
