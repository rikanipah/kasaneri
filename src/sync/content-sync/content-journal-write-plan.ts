/** 内容同步日志写入与回收计划适配：读取有界状态交给共享 Rust 生成写入清单，TS 只在原事务内落盘。 */
import { callRustDomain } from '../../core/rust-core';
import type { Repository } from '../../core/model';
import type { ContentVersion } from './content-versions';
import {
  deleteAllPeerSeq,
  deleteContentDeletedSchedule,
  deleteContentLocal,
  deleteContentPending,
  deleteContentVersions,
  deleteDirtyNode,
  deleteSetting,
  enqueueUntrackedDirty,
  findOrphanNodes,
  insertContentVersion,
  localClearId,
  publishConfirmedVersions,
  queueAllActiveDirty,
  readAckReceiptEntries,
  readLocalVersionRow,
  readNodeContentRow,
  readNodeVersionIds,
  readReadingState,
  updateAppliedVersion,
  writeLocalVersion,
} from '../store';

export type ContentWrite =
  | { type: 'enqueueUntracked' }
  | { type: 'queueAllActiveDirty' }
  | { type: 'deleteAllPeerSeq' }
  | {
      type: 'insertVersion';
      versionId: string;
      nodeId: string;
      parentsJson: string;
      valueJson: string;
      createdAt: number;
      seq: number;
      originDeviceName: string | null;
    }
  | { type: 'setSetting'; key: string; value: unknown }
  | { type: 'writeLocalVersion'; nodeId: string; versionId: string; appliedVersionId: string | null }
  | { type: 'deleteDirtyNode'; nodeId: string }
  | { type: 'updateAppliedVersion'; nodeId: string; versionId: string }
  | { type: 'deleteContentLocal'; nodeId: string }
  | { type: 'deleteContentPending'; nodeId: string }
  | { type: 'deleteContentDeletedSchedule'; nodeId: string }
  | { type: 'deleteContentVersions'; nodeId: string }
  | { type: 'deleteSetting'; key: string };

type CapturePlan = { versions: ContentVersion[]; writes: ContentWrite[] };
type GcPlan = {
  status: 'skipped' | 'ready' | 'orphans';
  skipped?: string;
  confirmed?: number;
  before?: number;
  limit?: number;
  writes: ContentWrite[];
};
type AckPlan = { ok: boolean; writes: ContentWrite[]; publish: number | null };
type CaptureNodeRow = {
  kind: string;
  parent_id: string | null;
  source_id: string | null;
  title: string;
  content: string;
  answer: string;
  content_objects: string;
  answer_objects: string;
  anchor: string | null;
  position: number;
  priority: number | null;
  deleted_at: string | null;
};

const SEQ_OUT_OF_RANGE = '内容版本序号超出范围';

function contentWritePlan<T>(op: string, args: object): T {
  try {
    return callRustDomain<T>(op, args);
  } catch (error) {
    if (error instanceof Error && error.message.includes(SEQ_OUT_OF_RANGE)) throw Error(SEQ_OUT_OF_RANGE);
    throw error;
  }
}

/** 执行 Rust 给出的写入清单；返回入队/清游标行数与回收的版本数。 */
export function applyContentWrites(
  repository: Repository,
  writes: readonly ContentWrite[],
): { changes: number; versions: number } {
  let changes = 0;
  let versions = 0;
  for (const write of writes) {
    switch (write.type) {
      case 'enqueueUntracked':
        changes += enqueueUntrackedDirty(repository);
        break;
      case 'queueAllActiveDirty':
        changes += queueAllActiveDirty(repository);
        break;
      case 'deleteAllPeerSeq':
        changes += deleteAllPeerSeq(repository);
        break;
      case 'insertVersion':
        insertContentVersion(
          repository,
          write.versionId,
          write.nodeId,
          write.parentsJson,
          write.valueJson,
          write.createdAt,
          write.seq,
          write.originDeviceName ?? undefined,
        );
        break;
      case 'setSetting':
        repository.setSetting(write.key, write.value);
        break;
      case 'writeLocalVersion':
        writeLocalVersion(repository, write.nodeId, write.versionId, write.appliedVersionId);
        break;
      case 'deleteDirtyNode':
        deleteDirtyNode(repository, write.nodeId);
        break;
      case 'updateAppliedVersion':
        updateAppliedVersion(repository, write.nodeId, write.versionId);
        break;
      case 'deleteContentLocal':
        deleteContentLocal(repository, write.nodeId);
        break;
      case 'deleteContentPending':
        deleteContentPending(repository, write.nodeId);
        break;
      case 'deleteContentDeletedSchedule':
        deleteContentDeletedSchedule(repository, write.nodeId);
        break;
      case 'deleteContentVersions':
        versions += deleteContentVersions(repository, write.nodeId);
        break;
      case 'deleteSetting':
        deleteSetting(repository, write.key);
        break;
    }
  }
  return { changes, versions };
}

export function planContentEnqueue(): ContentWrite[] {
  return contentWritePlan<{ writes: ContentWrite[] }>('planContentEnqueue', {}).writes;
}

export function planContentPrepare(): ContentWrite[] {
  return contentWritePlan<{ writes: ContentWrite[] }>('planContentPrepare', {}).writes;
}

function captureNodeInput(repository: Repository, nodeId: string, existing: string[]) {
  const saved = repository.getSetting(`todoAdjustment:${nodeId}`) as { cycle?: { at?: unknown } } | null;
  const at = saved?.cycle?.at;
  return {
    nodeId,
    row: readNodeContentRow<CaptureNodeRow>(repository, nodeId) ?? null,
    local: readLocalVersionRow(repository, nodeId) ?? null,
    existing,
    settings: {
      todoStart: repository.getSetting(`todoStart:${nodeId}`) ?? null,
      todoAdjustment: saved ?? null,
      kindTransition: repository.getSetting(`kindTransition:${nodeId}`) ?? null,
    },
    clearId: localClearId(repository, nodeId),
    reading: readReadingState(repository, nodeId) ?? null,
    todoEvent: typeof at === 'number' ? (repository.reading.lastTodoEvent(nodeId, at) ?? null) : null,
  };
}

export function planContentCapture(repository: Repository, nodeIds: readonly string[], published = false): CapturePlan {
  const existingByNode = new Map<string, string[]>();
  if (nodeIds.length) {
    for (const row of readNodeVersionIds(repository, JSON.stringify([...new Set(nodeIds)]))) {
      const list = existingByNode.get(row.node_id) ?? [];
      list.push(row.version_id);
      existingByNode.set(row.node_id, list);
    }
  }
  const nodes = nodeIds.map(nodeId => captureNodeInput(repository, nodeId, existingByNode.get(nodeId) ?? []));
  return contentWritePlan<CapturePlan>('planContentCaptureDirty', {
    now: Date.now(),
    published,
    ascending: repository.ascendingTodoPriority,
    deviceName: repository.getSetting('syncDeviceName') ?? null,
    sequence: repository.getSetting('syncContentSequence') ?? null,
    nodes,
  });
}

export function planContentGarbage(
  repository: Repository,
  options: { olderThanMs?: number; limit?: number; requiredPeerIds?: string[] } = {},
  indexId: () => string,
): { nodes: number; versions: number; skipped: string } {
  const peers = [...new Set(options.requiredPeerIds ?? [])];
  const receipts = peers.map(peerId => ({
    peerId,
    value: repository.getSetting('syncContentAck:' + peerId) ?? null,
  }));
  const base = {
    requiredPeerIds: peers,
    receipts,
    indexId: peers.length ? indexId() : null,
    olderThanMs: options.olderThanMs,
    limit: options.limit,
    now: Date.now(),
  };
  const first = contentWritePlan<GcPlan>('planContentGc', base);
  if (first.status !== 'ready') return { nodes: 0, versions: 0, skipped: first.skipped ?? '' };
  const orphans = findOrphanNodes(repository, first.before ?? 0, first.confirmed ?? 0, first.limit ?? 500);
  if (!orphans.length) return { nodes: 0, versions: 0, skipped: '' };
  const plan = contentWritePlan<GcPlan>('planContentGc', { ...base, orphans });
  let versions = 0;
  repository.transaction(() => {
    versions = applyContentWrites(repository, plan.writes).versions;
  });
  return { nodes: orphans.length, versions, skipped: '' };
}

export function acknowledgeContent(
  repository: Repository,
  deviceId: string,
  indexId: string,
  seq: number,
  currentIndexId: () => string,
): boolean {
  const plan = contentWritePlan<AckPlan>('planContentAck', {
    deviceId,
    indexId,
    seq,
    currentIndexId: currentIndexId(),
    sequence: repository.getSetting('syncContentSequence') ?? null,
    receipts: readAckReceiptEntries(repository),
  });
  if (!plan.ok) return false;
  applyContentWrites(repository, plan.writes);
  if (plan.publish !== null) publishConfirmedVersions(repository, plan.publish);
  return true;
}
