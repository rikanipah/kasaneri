/** 内容版本应用、依赖拓扑调度与孤儿历史垃圾回收。 */
import { callRustDomain } from '../../core/rust-core';
import { matchesDeletionHistory } from './content-deletion';
import { applyAdjustment } from './content-adjustment';
import { planKindTransition } from '../op-reducers';
import { planReadingPointMove } from './content-reading-points';
import { planPointEdit, withReadingPointSave } from './reading-point-exchange';
import type { NodeKind, Repository } from '../../core/model';
import {
  archiveDeletedCardConflicts,
  deleteContentDeletedSchedule,
  deleteContentLocal,
  deleteContentPending,
  deleteContentVersions,
  deleteDirtyNode,
  deletePendingNode,
  deleteSetting,
  findOrphanNodes,
  insertTodoStart,
  isPurgedNode,
  localClearId,
  nodeExists,
  readDeletedSchedule,
  readLiveChildIds,
  readPendingNodeIds,
  readReadingState,
  setReadingEnabled,
  setReviewEnabled,
  writeLocalVersion,
} from '../store';
import { type CardContent, type ContentVersion } from './content-versions';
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
  insert(version: ContentVersion): boolean;
  inspect(nodeId: string): { heads: ContentVersion[]; missing: string[] };
  localVersion(nodeId: string): ContentVersion | null;
  setLocalVersion(version: ContentVersion, confirmed?: boolean): void;
  missingAttachments(content: string, answer: string): string[];
}

type ApplyHeadPlan =
  | { decision: 'history'; ids: string[] }
  | { decision: 'empty' }
  | { decision: 'conflict'; versionIds: string[] }
  | { decision: 'editing' }
  | { decision: 'current' | 'continue'; head: ContentVersion; insertHead: boolean };

type PlacementPlan =
  | { status: 'pending'; reason: 'structure' }
  | { status: 'pending'; reason: 'cycle' | 'parent'; ids: string[] }
  | { status: 'ok'; folderId: string | null; priority: number | null };

type PlacementOk = { folderId: string | null; priority: number | null };

type ApplyWrite =
  | { type: 'writeSyncedNode'; restore: boolean }
  | { type: 'kindTransition' }
  | { type: 'movePoints' }
  | { type: 'applyAdjustment' }
  | { type: 'insertTodoStart'; nodeId: string; due: number }
  | { type: 'setSetting'; key: string; value: unknown }
  | { type: 'deleteSetting'; key: string }
  | { type: 'setReviewEnabled'; nodeId: string; enabled: number }
  | { type: 'setReadingEnabled'; nodeId: string; enabled: number }
  | { type: 'writeLocalVersion'; nodeId: string; versionId: string; appliedVersionId: string | null }
  | { type: 'deleteDirtyNode'; nodeId: string }
  | { type: 'removeSyncedNode'; nodeId: string };

type ApplyStepPlan =
  | {
      decision: 'result';
      result: ApplyContentResult;
      writes: ApplyWrite[];
      deferredSource: string | null;
      placement: PlacementOk | null;
    }
  | {
      decision: 'write';
      result: { status: 'applied'; versionId: string };
      placement: PlacementOk;
      effectiveSourceId: string | null;
      readingPointSave: boolean;
      write: ApplyWrite[];
      tail: ApplyWrite[];
      deferredSource: string | null;
    };

/** 提取正文与答案中的附件引用编号，去重排序规则交给共享 Rust。 */
export function planContentAssetIds(content: string, answer: string): string[] {
  return callRustDomain<string[]>('planContentAssetIds', { content, answer });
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

export function applyContentNode(
  host: ContentJournalApplyHost,
  nodeId: string,
  editing = false,
  chosenDeletion?: string,
): ApplyContentResult {
  return host.repository.transaction(() => {
    const result = applyVersion(host, nodeId, editing);
    if (chosenDeletion && result.status === 'applied' && result.versionId === chosenDeletion) {
      archiveDeletedCardConflicts(host.repository, nodeId);
    }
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

  const pendingPlan = callRustDomain<{ deferrable: string[]; hasDeferredCycle: boolean }>('planContentApplyPending', {
    results: [...results.entries()].map(([nodeId, result]) => ({ nodeId, result })),
  });
  const deferrable = new Set(pendingPlan.deferrable);
  const hasDeferredCycle = pendingPlan.hasDeferredCycle;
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
        const existing = [...deferredSources].filter(sourceId => nodeExists(host.repository, sourceId));
        const merged = callRustDomain<{
          entries: Array<{ nodeId: string; result: ApplyContentResult }>;
          rollback: boolean;
        }>('planContentApplyPendingMerge', {
          results: [...results.entries()].map(([nodeId, result]) => ({ nodeId, result })),
          updates: [...subResults.entries()].map(([nodeId, result]) => ({ nodeId, result })),
          deferredSources: [...deferredSources],
          existing,
        });
        if (merged.rollback) throw rollbackSentinel;
        results.clear();
        for (const { nodeId, result } of merged.entries) results.set(nodeId, result);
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
  const { parentId } = value;
  const ascending = host.repository.ascendingTodoPriority;
  const path =
    typeof parentId === 'string' && parentId
      ? host.repository.path(parentId).map(node => ({ id: node.id, parentId: node.parentId ?? null, kind: node.kind }))
      : null;
  const plan = callRustDomain<PlacementPlan>('planContentApplyPlacement', {
    nodeId,
    value,
    storedKind: storedKind ?? null,
    ascending,
    transitionBlocked: planKindTransition(host.repository, nodeId, storedKind, value) === false,
    path,
  });
  if (plan.status === 'pending') return plan;
  let movePoints = planReadingPointMove(host.repository, nodeId, value, () => host.localVersion(nodeId)?.id);
  if (movePoints === false && storedKind === value.kind) movePoints = planPointEdit(host.repository, nodeId, value);
  if (movePoints === false) return { status: 'pending', reason: 'structure' };
  return { folderId: plan.folderId, priority: plan.priority, movePoints };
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
  const previous = host.localVersion(nodeId);
  const headPlan = callRustDomain<ApplyHeadPlan>('planContentApplyHead', {
    nodeId,
    editing,
    heads,
    missing,
    deletionGuard: host.repository.getSetting(`syncDeletionGuard:${nodeId}`),
    previousId: previous?.id ?? null,
  });
  if (headPlan.decision === 'history') return { status: 'pending', reason: 'history', ids: headPlan.ids };
  if (headPlan.decision === 'empty') return { status: 'empty' };
  if (headPlan.decision === 'conflict') return { status: 'conflict', versionIds: headPlan.versionIds };
  if (headPlan.decision === 'editing') return { status: 'pending', reason: 'editing' };
  if (headPlan.insertHead) host.insert(headPlan.head);
  if (headPlan.decision === 'current') {
    host.setLocalVersion(headPlan.head, true);
    return { status: 'current', versionId: headPlan.head.id };
  }
  // 只折叠完整结果一致的分支；父链取全部当前头，旧版本重传不会重新产生冲突。
  const head = headPlan.head;
  const value = head.value;
  const current = host.repository.getNode(nodeId);
  const stored = current ?? host.repository.getNode(nodeId, true);
  const purged = !stored && isPurgedNode(host.repository, nodeId);
  const guard = host.repository.getSetting(`syncDeletionGuard:${nodeId}`);
  const guardHead = guard && typeof guard === 'object' ? (guard as { head?: unknown }).head : undefined;
  const historyOk =
    !value && current && guardHead === head.id
      ? matchesDeletionHistory(host.repository, nodeId, (guard as { digest?: unknown }).digest)
      : true;
  const liveChildIds =
    !value && current?.hasChildren ? readLiveChildIds(host.repository, nodeId).map(row => String(row.id)) : null;
  const restoring = !current && !!stored;
  const deletedSchedule =
    restoring && stored && value && stored.kind === value.kind
      ? (readDeletedSchedule(host.repository, nodeId) ?? null)
      : null;
  const transition = value ? planKindTransition(host.repository, nodeId, stored?.kind, value) : undefined;
  const path =
    value && typeof value.parentId === 'string' && value.parentId
      ? host.repository
          .path(value.parentId)
          .map(node => ({ id: node.id, parentId: node.parentId ?? null, kind: node.kind }))
      : null;
  const sourceId = value?.sourceId;
  const source =
    typeof sourceId !== 'string'
      ? null
      : nodeExists(host.repository, sourceId)
        ? { exists: true, dead: false }
        : (() => {
            const { missing, heads } = host.inspect(sourceId);
            return { exists: false, missing, heads, purged: isPurgedNode(host.repository, sourceId) };
          })();
  const attachments =
    value && typeof value.title === 'string' && typeof value.content === 'string' && typeof value.answer === 'string'
      ? host.missingAttachments(value.content, value.answer)
      : [];
  const todoStart =
    value && !stored && !purged
      ? {
          ascending: host.repository.ascendingTodoPriority,
          localClear: !!localClearId(host.repository, nodeId),
          unavailable: !!host.repository.getSetting(`todoStartUnavailable:${nodeId}`),
          existingSeed: !!host.repository.getSetting(`todoStart:${nodeId}`),
          readingStateExists: !!readReadingState(host.repository, nodeId),
        }
      : null;
  const plan = callRustDomain<ApplyStepPlan>('planContentApplyStep', {
    nodeId,
    head,
    allowPurged,
    current: current
      ? {
          kind: current.kind,
          title: current.title,
          hasChildren: current.hasChildren,
          content: current.content,
          answer: current.answer,
        }
      : null,
    stored: stored ? { kind: stored.kind } : null,
    purged,
    guard: guard ?? null,
    historyOk,
    liveChildIds,
    previous: previous ? { value: previous.value } : null,
    deferrableSources: deferrableSources ? [...deferrableSources] : [],
    placement: {
      ascending: host.repository.ascendingTodoPriority,
      transitionBlocked: transition === false,
      path,
    },
    hasTransition: typeof transition === 'function',
    source,
    attachments,
    deletedSchedule,
    todoStart,
  });
  if (plan.deferredSource) deferredSources?.add(plan.deferredSource);
  let movePoints: ((versionId: string) => void) | undefined;
  if (plan.placement && value) {
    const planned = planReadingPointMove(host.repository, nodeId, value, () => host.localVersion(nodeId)?.id);
    const resolved =
      planned === false && stored?.kind === value.kind ? planPointEdit(host.repository, nodeId, value) : planned;
    if (resolved === false) return { status: 'pending', reason: 'structure' };
    movePoints = resolved;
  }
  if (plan.decision === 'result') {
    for (const write of plan.writes) {
      switch (write.type) {
        case 'deleteSetting':
          deleteSetting(host.repository, write.key);
          break;
        case 'removeSyncedNode':
          if (current) host.repository.removeSyncedNode(current);
          break;
        case 'writeLocalVersion':
          writeLocalVersion(host.repository, write.nodeId, write.versionId, write.appliedVersionId);
          break;
        case 'deleteDirtyNode':
          deleteDirtyNode(host.repository, write.nodeId);
          break;
        default:
          break;
      }
    }
    return plan.result;
  }
  if (!value) return { status: 'pending', reason: 'structure' };
  const runWrite = () => {
    for (const write of plan.write) {
      switch (write.type) {
        case 'writeSyncedNode':
          host.repository.writeSyncedNode(
            {
              id: nodeId,
              ...value,
              priority: plan.placement.priority,
              sourceId: plan.effectiveSourceId,
              folderId: plan.placement.folderId,
            },
            stored,
            write.restore,
          );
          break;
        case 'kindTransition':
          if (typeof transition === 'function') transition();
          break;
        case 'insertTodoStart':
          insertTodoStart(host.repository, write.nodeId, write.due);
          break;
        case 'setSetting':
          host.repository.setSetting(write.key, write.value);
          break;
        case 'movePoints':
          movePoints?.(head.id);
          break;
        default:
          break;
      }
    }
  };
  // 只在已验证本地坐标的更新路径为移动前后建档，新增和恢复等待点事件到齐。
  if (plan.readingPointSave) withReadingPointSave(host.repository, nodeId, runWrite);
  else runWrite();
  for (const write of plan.tail) {
    switch (write.type) {
      case 'applyAdjustment':
        applyAdjustment(host.repository, nodeId, value);
        break;
      case 'setReviewEnabled':
        setReviewEnabled(host.repository, write.nodeId, write.enabled);
        break;
      case 'setReadingEnabled':
        setReadingEnabled(host.repository, write.nodeId, write.enabled);
        break;
      case 'writeLocalVersion':
        writeLocalVersion(host.repository, write.nodeId, write.versionId, write.appliedVersionId);
        break;
      case 'deleteDirtyNode':
        deleteDirtyNode(host.repository, write.nodeId);
        break;
      case 'setSetting':
        host.repository.setSetting(write.key, write.value);
        break;
      default:
        break;
    }
  }
  return plan.result;
}
