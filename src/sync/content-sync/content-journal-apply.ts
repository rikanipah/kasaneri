/** 内容版本应用、依赖拓扑调度与孤儿历史垃圾回收。 */
import { matchesDeletionHistory } from './content-deletion';
import { applyAdjustment } from './content-adjustment';
import { planKindTransition, receiveTodoStart } from '../op-reducers';
import { planReadingPointMove } from './content-reading-points';
import { planPointEdit, withReadingPointSave } from './reading-point-exchange';
import type { NodeKind, Repository } from '../../core/model';
import {
  ASCENDING_TODO_PRIORITY_SCALE,
  isPriorityInteger,
  legacyTodoPriorityToAscending,
} from '../../core/priority-queue';
import {
  deleteContentDeletedSchedule,
  deleteContentLocal,
  deleteContentPending,
  deleteContentVersions,
  deleteDirtyNode,
  deletePendingNode,
  deleteSetting,
  findOrphanNodes,
  isPurgedNode,
  nodeExists,
  readDeletedSchedule,
  readLiveChildIds,
  readPendingNodeIds,
  setReadingEnabled,
  setReviewEnabled,
} from '../store';
import { contentVersionCandidates, type CardContent, type ContentVersion } from './content-versions';

export type ApplyContentResult =
  | { status: 'empty' }
  | { status: 'applied' | 'current'; versionId: string; merged?: boolean }
  | { status: 'conflict'; versionIds: string[] }
  | { status: 'pending'; reason: 'history' | 'attachment' | 'parent' | 'source' | 'children' | 'cycle'; ids: string[] }
  | { status: 'pending'; reason: 'structure' | 'deletion' | 'restore' | 'invalid-text' | 'editing' };

export interface ContentJournalApplyHost {
  repository: Repository;
  indexId(): string;
  captureIfDirty(nodeId: string): void;
  inspect(nodeId: string): { heads: ContentVersion[]; missing: string[] };
  localVersion(nodeId: string): ContentVersion | null;
  setLocalVersion(version: ContentVersion, confirmed?: boolean): void;
  missingAttachments(content: string, answer: string): string[];
}

type GarbageStore = Pick<Repository, 'getSetting' | 'transaction'> &
  Parameters<typeof findOrphanNodes>[0] &
  Parameters<typeof deleteContentLocal>[0] &
  Parameters<typeof deleteContentPending>[0] &
  Parameters<typeof deleteDirtyNode>[0] &
  Parameters<typeof deleteContentDeletedSchedule>[0] &
  Parameters<typeof deleteSetting<`syncContentEditChoice:${string}` | `syncDeletionGuard:${string}`>>[0] &
  Parameters<typeof deleteContentVersions>[0];

export function collectJournalGarbage(
  host: { readonly repository: GarbageStore; indexId(): string },
  {
    olderThanMs = 90 * 24 * 60 * 60 * 1000,
    limit = 500,
    requiredPeerIds = [],
  }: { olderThanMs?: number; limit?: number; requiredPeerIds?: string[] } = {},
): { nodes: number; versions: number; skipped: string } {
  const peers = [...new Set(requiredPeerIds)];
  if (!peers.length || peers.some(id => !id))
    return { nodes: 0, versions: 0, skipped: '设备身份未齐全，尚无可用确认水位' };
  const receipts = peers.map(
    id => host.repository.getSetting('syncContentAck:' + id) as { indexId?: string; seq?: number } | null,
  );
  const indexId = host.indexId();
  if (
    receipts.some(
      value => !value || value.indexId !== indexId || !Number.isSafeInteger(value.seq) || Number(value.seq) < 0,
    )
  )
    return { nodes: 0, versions: 0, skipped: '仍有设备未确认本机当前代次水位' };
  const confirmed = Math.min(...receipts.map(value => Number(value!.seq)));
  const before = Date.now() - Math.max(0, olderThanMs);
  const orphans = findOrphanNodes(host.repository, before, confirmed, limit);
  if (!orphans.length) return { nodes: 0, versions: 0, skipped: '' };
  let versions = 0;
  host.repository.transaction(() => {
    for (const { nodeId } of orphans) {
      deleteContentLocal(host.repository, nodeId);
      deleteContentPending(host.repository, nodeId);
      deleteDirtyNode(host.repository, nodeId);
      deleteContentDeletedSchedule(host.repository, nodeId);
      deleteSetting(host.repository, `syncContentEditChoice:${nodeId}`);
      deleteSetting(host.repository, `syncDeletionGuard:${nodeId}`);
      versions += deleteContentVersions(host.repository, nodeId);
    }
  });
  return { nodes: orphans.length, versions, skipped: '' };
}

export function applyContentNode(host: ContentJournalApplyHost, nodeId: string, editing = false): ApplyContentResult {
  return host.repository.transaction(() => {
    const result = applyVersion(host, nodeId, editing);
    if (result.status === 'applied' || result.status === 'current' || result.status === 'empty') {
      deletePendingNode(host.repository, nodeId);
    }
    return result;
  });
}

export function applyPendingContentNodes(
  host: ContentJournalApplyHost,
  protectedIds: ReadonlySet<string> = new Set(),
): Array<{ nodeId: string; result: ApplyContentResult }> {
  const queue = readPendingNodeIds(host.repository).map(row => String(row.node_id));
  const results = new Map<string, ApplyContentResult>();
  const waiting = new Map<string, Set<string>>();
  const queued = new Set(queue);
  for (let index = 0; index < queue.length; index++) {
    const nodeId = queue[index];
    queued.delete(nodeId);
    const result = applyContentNode(host, nodeId, protectedIds.has(nodeId));
    results.set(nodeId, result);
    if (
      result.status === 'pending' &&
      (result.reason === 'parent' ||
        result.reason === 'source' ||
        result.reason === 'children' ||
        result.reason === 'cycle')
    ) {
      for (const id of result.ids) {
        const dependents = waiting.get(id) ?? new Set<string>();
        dependents.add(nodeId);
        waiting.set(id, dependents);
      }
    } else if (result.status === 'applied') {
      for (const dependent of waiting.get(nodeId) ?? []) {
        if (queued.has(dependent)) continue;
        queued.add(dependent);
        queue.push(dependent);
      }
      waiting.delete(nodeId);
    }
  }

  const deferrable = new Set(
    [...results.entries()]
      .filter(
        ([, res]) =>
          res.status === 'pending' &&
          (res.reason === 'parent' || res.reason === 'source' || res.reason === 'children' || res.reason === 'cycle'),
      )
      .map(([id]) => id),
  );
  const hasDeferredCycle = [...results.entries()].some(
    ([, res]) =>
      res.status === 'pending' &&
      res.reason === 'source' &&
      res.ids.length > 0 &&
      res.ids.every(id => deferrable.has(id)),
  );
  if (hasDeferredCycle) {
    const rollbackSentinel = Symbol('deferred-source-rollback');
    try {
      host.repository.transaction(() => {
        const subQueue = [...deferrable];
        const subQueued = new Set(subQueue);
        const subWaiting = new Map<string, Set<string>>();
        const deferredSources = new Set<string>();
        const subResults = new Map<string, ApplyContentResult>();
        for (let index = 0; index < subQueue.length; index++) {
          const nodeId = subQueue[index];
          subQueued.delete(nodeId);
          const result = applyVersion(host, nodeId, protectedIds.has(nodeId), deferrable, deferredSources);
          if (result.status === 'applied' || result.status === 'current' || result.status === 'empty') {
            deletePendingNode(host.repository, nodeId);
          }
          subResults.set(nodeId, result);
          if (
            result.status === 'pending' &&
            (result.reason === 'parent' ||
              result.reason === 'source' ||
              result.reason === 'children' ||
              result.reason === 'cycle')
          ) {
            for (const id of result.ids) {
              const dependents = subWaiting.get(id) ?? new Set<string>();
              dependents.add(nodeId);
              subWaiting.set(id, dependents);
            }
          } else if (result.status === 'applied') {
            for (const dependent of subWaiting.get(nodeId) ?? []) {
              if (subQueued.has(dependent)) continue;
              subQueued.add(dependent);
              subQueue.push(dependent);
            }
            subWaiting.delete(nodeId);
          }
        }
        for (const sourceId of deferredSources) {
          if (!nodeExists(host.repository, sourceId)) throw rollbackSentinel;
        }
        for (const [nodeId, result] of subResults) results.set(nodeId, result);
      });
    } catch (error) {
      if (error !== rollbackSentinel) throw error;
    }
  }
  return [...results].map(([nodeId, result]) => ({ nodeId, result }));
}

export function placement(
  host: ContentJournalApplyHost,
  nodeId: string,
  value: CardContent,
  storedKind?: NodeKind,
):
  | { folderId: string | null; priority: number | null; movePoints?: (version: string) => void }
  | Extract<ApplyContentResult, { status: 'pending' }> {
  const { kind, parentId, sourceId, position, priority, priorityScale } = value;
  const tagged = priorityScale === ASCENDING_TODO_PRIORITY_SCALE;
  const ascending = host.repository.ascendingTodoPriority;
  if (
    !['folder', 'topic', 'material', 'cloze'].includes(kind) ||
    planKindTransition(host.repository, nodeId, storedKind, value) === false ||
    (storedKind && (storedKind === 'folder') !== (kind === 'folder')) ||
    !Number.isSafeInteger(position) ||
    (priorityScale !== undefined && (!tagged || !ascending)) ||
    (tagged ? !isPriorityInteger(priority) : priority !== null && !isPriorityInteger(priority, 9)) ||
    (parentId !== null && (typeof parentId !== 'string' || !parentId)) ||
    (sourceId !== null && (typeof sourceId !== 'string' || !sourceId || sourceId === nodeId))
  ) {
    return { status: 'pending', reason: 'structure' };
  }
  let folderId: string | null = null;
  if (parentId !== null) {
    const path = host.repository.path(parentId);
    if (path.some(node => node.id === nodeId)) return { status: 'pending', reason: 'cycle', ids: [parentId] };
    if (!path.length) return { status: 'pending', reason: 'parent', ids: [parentId] };
    const missingParent = path[0].parentId;
    if (missingParent !== null) return { status: 'pending', reason: 'parent', ids: [missingParent] };
    if (kind === 'folder' && path.at(-1)?.kind !== 'folder') return { status: 'pending', reason: 'structure' };
    if (kind !== 'folder') folderId = path.reverse().find(node => node.kind === 'folder')?.id ?? null;
  }
  if (kind !== 'folder' && !folderId) return { status: 'pending', reason: 'structure' };
  let movePoints = planReadingPointMove(host.repository, nodeId, value, () => host.localVersion(nodeId)?.id);
  if (movePoints === false && storedKind === value.kind) movePoints = planPointEdit(host.repository, nodeId, value);
  if (movePoints === false) return { status: 'pending', reason: 'structure' };
  return { folderId, priority: ascending && !tagged ? legacyTodoPriorityToAscending(priority) : priority, movePoints };
}

function isDeadSource(host: ContentJournalApplyHost, sourceId: string): boolean {
  const { heads, missing } = host.inspect(sourceId);
  if (missing.length) return false;
  if (heads.length === 1 && heads[0].value === null) return true;
  return !heads.length && isPurgedNode(host.repository, sourceId);
}

export function applyVersion(
  host: ContentJournalApplyHost,
  nodeId: string,
  editing: boolean,
  deferrableSources?: ReadonlySet<string>,
  deferredSources?: Set<string>,
  allowPurged = false,
): ApplyContentResult {
  host.captureIfDirty(nodeId);

  const { heads, missing } = host.inspect(nodeId);
  if (missing.length) return { status: 'pending', reason: 'history', ids: missing };
  if (!heads.length) return { status: 'empty' };

  // 回执只说明版本已送达。并行修改须由用户明确选择，不能按发布时间覆盖。
  if (heads.length > 1) return { status: 'conflict', versionIds: heads.map(version => version.id) };
  const head = heads[0];
  const previous = host.localVersion(nodeId);
  if (head.id === previous?.id) {
    host.setLocalVersion(head, true);
    return { status: 'current', versionId: head.id };
  }
  if (editing) return { status: 'pending', reason: 'editing' };
  const value = head.value;
  const current = host.repository.getNode(nodeId);
  if (!value) {
    if (nodeId === 'folder:unfiled') return { status: 'pending', reason: 'deletion' };
    const key = `syncDeletionGuard:${nodeId}` as const;
    const guard = host.repository.getSetting(key) as { head: string; digest?: string } | null;
    if (current && guard?.head === head.id && !matchesDeletionHistory(host.repository, nodeId, guard.digest)) {
      return { status: 'pending', reason: 'deletion' };
    }
    if (current?.hasChildren) {
      const ids = readLiveChildIds(host.repository, nodeId).map(row => String(row.id));
      return { status: 'pending', reason: 'children', ids };
    }
    if (guard) deleteSetting(host.repository, key);
    if (current) host.repository.removeSyncedNode(current);
    host.setLocalVersion(head, true);
    return { status: 'applied', versionId: head.id };
  }
  const stored = current ?? host.repository.getNode(nodeId, true);
  const restoring = !current && !!stored;
  const purged = !stored && isPurgedNode(host.repository, nodeId);
  if (!purged && previous && contentVersionCandidates(nodeId, head.parents, previous.value).includes(head.id)) {
    host.setLocalVersion(head, true);
    return { status: 'applied', versionId: head.id };
  }
  const { kind, sourceId, title, content, answer } = value;
  if (
    typeof title !== 'string' ||
    typeof content !== 'string' ||
    typeof answer !== 'string' ||
    (title !== current?.title && !title.trim())
  )
    return { status: 'pending', reason: 'invalid-text' };
  const place = placement(host, nodeId, value, stored?.kind);
  if ('status' in place) return place;
  const { folderId, priority } = place;
  let effectiveSourceId = sourceId;
  if (sourceId !== null && !nodeExists(host.repository, sourceId)) {
    if (deferrableSources?.has(sourceId)) {
      deferredSources?.add(sourceId);
    } else if (isDeadSource(host, sourceId)) {
      effectiveSourceId = null;
    } else {
      return { status: 'pending', reason: 'source', ids: [sourceId] };
    }
  }
  const attachments = host.missingAttachments(content, answer);
  if (attachments.length) return { status: 'pending', reason: 'attachment', ids: attachments };
  if (purged && !allowPurged) return { status: 'pending', reason: 'restore' };

  const schedule = restoring && stored.kind === kind ? readDeletedSchedule(host.repository, nodeId) : null;
  const transition = planKindTransition(host.repository, nodeId, stored?.kind, value);
  if (transition === false) return { status: 'pending', reason: 'structure' };
  const write = () => {
    host.repository.writeSyncedNode(
      { id: nodeId, ...value, priority, sourceId: effectiveSourceId, folderId },
      stored,
      restoring,
    );
    transition?.();
    if (!stored && !purged) receiveTodoStart(host.repository, nodeId, head.id, value);
    place.movePoints?.(head.id);
  };
  // 只在已验证本地坐标的更新路径为移动前后建档，新增和恢复等待点事件到齐。
  if (current && current.kind !== 'folder' && (current.content !== content || current.answer !== answer))
    withReadingPointSave(host.repository, nodeId, write);
  else write();
  if (!restoring && !transition) applyAdjustment(host.repository, nodeId, value);
  if (typeof schedule?.review === 'number') setReviewEnabled(host.repository, nodeId, schedule.review);
  if (typeof schedule?.reading === 'number') setReadingEnabled(host.repository, nodeId, schedule.reading);
  host.setLocalVersion(head, true);
  return { status: 'applied', versionId: head.id };
}
