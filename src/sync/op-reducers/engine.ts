/** 增量同步核心引擎：收集与幂等应用操作日志、重放挂起队列并检测排程冲突。 */
import { t } from '../../core/i18n';
// 评价与阅读沿用原日志格式。新版对端另交换队列状态和撤销操作。
// 重放按事件编号去重，缺卡时先暂存，有分歧时保留双方排程供选择。
import type { Repository } from '../../data/database';
import {
  applyStudyChange,
  readSchedule,
  studyChangeFromRow,
  studyChangePrefix,
  studyChangeSession,
  syncedDayLearning,
} from './study-changes';
import {
  MEMORY_EVENT_PREFIX,
  applyMemoryOp,
  memoryEventIds,
  memoryEventOps,
  retiredMemoryEventIds,
} from './memory-ops';
import { EventIdSet, eventIdsDigest } from './event-index';
import { appendSyncOp, touchSyncOp } from './op-stream';
import {
  deleteDeltaRows,
  deleteDiscardedPendingSettings,
  deleteSetting,
  insertPendingOpSetting,
  insertReadingLog,
  insertReviewLog,
  installEventIndexDelta,
  installEventIndexRevision,
  installEventIndexTriggers,
  isInTransaction,
  isNodeStudyReady,
  isPurgedForSync,
  markReadingLogUndone,
  markReviewLogUndone,
  maxDeltaSeq,
  readDataVersion,
  readDeltaRows,
  readDiscardedEventIds,
  readEventIndexRevision,
  readHistoryEventIds,
  readLatestLocalOp,
  readPendingSyncOps,
  readReadingLogRows,
  readReadingState,
  readReviewCard,
  readReviewLogRows,
  readStudyChangeRows,
  rememberDiscardedStudyEvent,
  setNodeTag,
  setReadingStateEnabled,
  setReviewCardEnabled,
  updateReadingProgress,
  updateReadingState,
  updateReviewCard,
} from '../store';

export interface SyncOp {
  id: string;
  kind: 'fsrs' | 'reading' | 'schedule' | 'memory';
  nodeId: string;
  reviewedAt: number;
  rating: number | null;
  action: string | null;
  algorithmVersion: string | null;
  beforeState: string;
  afterState: string;
  details: string;
  undoneAt: number | null;
}
export interface SyncConflict {
  nodeId: string;
  opId: string;
  opAt: number;
  localAt: number;
  reason: 'older' | 'diverged';
  incoming: SyncOp;
  local: SyncOp | null;
  localState: unknown;
}
export interface SyncApplyResult {
  applied: number;
  skipped: number;
  deferred?: number;
  conflicts?: SyncConflict[];
  zonesChanged?: boolean;
}
const pendingKey = (id: string) => 'syncPendingOp:' + id;

function opRow(table: 'review_log' | 'reading_log', row: any): SyncOp {
  return {
    id: String(row.event_id),
    kind: table === 'review_log' ? 'fsrs' : 'reading',
    nodeId: String(row.node_id),
    reviewedAt: Number(row.reviewed_at),
    rating: row.rating === null || row.rating === undefined ? null : Number(row.rating),
    action: row.action ? String(row.action) : null,
    algorithmVersion: row.algorithm_version ? String(row.algorithm_version) : null,
    beforeState: String(row.before_state || 'null'),
    afterState: String(row.after_state || 'null'),
    details: String(row.details || '{}'),
    undoneAt: row.undone_at ? Number(row.undone_at) : null,
  };
}

export function collectSyncOps(repository: Repository, ids: string[]): SyncOp[] {
  const result: SyncOp[] = [];
  if (!ids.length) return result;
  const unique = [...new Set(ids.map(String))].slice(0, 5000);

  const payload = JSON.stringify(unique);
  for (const row of readReviewLogRows(repository, payload)) result.push(opRow('review_log', row));
  for (const row of readReadingLogRows(repository, payload)) result.push(opRow('reading_log', row));
  const scheduleIds = unique.filter(id => id.startsWith(studyChangePrefix));
  if (scheduleIds.length)
    result.push(...readStudyChangeRows(repository, studyChangeSession, scheduleIds).map(studyChangeFromRow));
  const memoryIds = unique.filter(id => id.startsWith(MEMORY_EVENT_PREFIX));
  if (memoryIds.length) result.push(...memoryEventOps(repository, memoryIds));
  const order = new Map(unique.map((id, index) => [id, index]));
  return result.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}
function collectScheduleIds(repository: Repository, includeStudyChanges: boolean): string[] {
  return readHistoryEventIds(repository, includeStudyChanges, studyChangeSession);
}

function mergeEventIds(history: string[], memory: string[], includeStudyChanges: boolean): string[] {
  const first = includeStudyChanges ? history : memory,
    second = includeStudyChanges ? memory : history;
  const ids = new Set(first);
  for (const id of second) ids.add(id);
  return [...ids];
}

export function collectSyncIds(repository: Repository, includeStudyChanges = false): string[] {
  const history = collectScheduleIds(repository, includeStudyChanges);
  return mergeEventIds(history, memoryEventIds(repository), includeStudyChanges);
}

let eventReaderSerial = 0;

export function createEventIndexReader(repository: Repository) {
  installEventIndexRevision(repository);

  const serial = ++eventReaderSerial;
  const delta = `sync_event_delta_${serial}`;
  installEventIndexDelta(repository, delta);
  const indexColumns = {
    review_log: { source: 'history', delta: 'history', columns: ['event_id', 'reviewed_at'] },
    reading_log: { source: 'history', delta: 'history', columns: ['event_id', 'reviewed_at'] },
    study_operations: {
      source: 'history',
      delta: 'study',
      columns: ['event_id', 'session_id', 'reviewed_at', 'rowid'],
    },
    memory_events: { source: 'memory', delta: 'memory', columns: ['event_id'] },
    retired_memory_events: { source: 'retired', delta: 'retired', columns: ['event_id'] },
    sync_discarded_events: { source: 'retired', delta: 'discarded', columns: ['event_id'] },
  };
  installEventIndexTriggers(repository, serial, delta, indexColumns);

  type Source = { version: number; ids: string[] };
  type Listing = { ids: string[]; retiredIds?: string[] };
  let dataVersion: number | undefined;
  let history: (Source & { studyChanges: boolean }) | undefined;
  let memory: Source | undefined;
  let retired: (Source & { discarded: boolean; studyChanges: boolean }) | undefined;
  let available: Listing | undefined;
  let withReceipts: Listing | undefined;

  function includeRetired(ids: string[], studyChanges: boolean, includeDiscarded: boolean): string[] {
    if (!includeDiscarded) return ids;
    const discarded = readDiscardedEventIds(repository);
    return ids.concat(studyChanges ? discarded : discarded.filter(id => !id.startsWith(studyChangePrefix)));
  }

  function read(studyChanges: boolean, includeReceipts = false, includeDiscarded = false): Listing {
    if (isInTransaction(repository)) {
      const ids = collectSyncIds(repository, studyChanges);
      if (!includeReceipts) return { ids };
      const retiredIds = includeRetired(retiredMemoryEventIds(repository), studyChanges, includeDiscarded);
      return { ids: ids.concat(retiredIds), retiredIds };
    }

    const external = readDataVersion(repository);
    if (dataVersion !== external) {
      dataVersion = external;
      history = undefined;
      memory = undefined;
      retired = undefined;
      available = undefined;
      withReceipts = undefined;
    }
    const versions = readEventIndexRevision(repository);
    if (history?.version !== versions.history || history.studyChanges !== studyChanges) {
      history = { studyChanges, version: versions.history, ids: collectScheduleIds(repository, studyChanges) };
      available = undefined;
    }
    if (memory?.version !== versions.memory) {
      memory = { version: versions.memory, ids: memoryEventIds(repository) };
      available = undefined;
    }
    if (!available) {
      available = { ids: mergeEventIds(history.ids, memory.ids, studyChanges) };
      withReceipts = undefined;
    }
    if (!includeReceipts) return available;
    if (
      retired?.version !== versions.retired ||
      retired.discarded !== includeDiscarded ||
      retired.studyChanges !== studyChanges
    ) {
      retired = {
        version: versions.retired,
        discarded: includeDiscarded,
        studyChanges,
        ids: includeRetired(retiredMemoryEventIds(repository), studyChanges, includeDiscarded),
      };
      withReceipts = undefined;
    }
    return (withReceipts ??= {
      ids: retired.ids.length ? available.ids.concat(retired.ids) : available.ids,
      retiredIds: retired.ids,
    });
  }

  type DeltaRow = {
    seq: number;
    source: string;
    old_id: string | null;
    new_id: string | null;
    old_session: string | null;
    new_session: string | null;
  };
  type DigestCache = { studyChanges: boolean; receipts: boolean; discarded: boolean; set: EventIdSet; seq: number };
  const digestCaches = new Map<string, DigestCache>();
  let digestDataVersion: number | undefined;

  function applyDelta(cache: DigestCache, row: DeltaRow): void {
    if (row.source === 'retired' && !cache.receipts) return;
    if (row.source === 'discarded') {
      if (!cache.discarded) return;
      if (row.old_id !== null && (cache.studyChanges || !row.old_id.startsWith(studyChangePrefix)))
        cache.set.remove(row.old_id);
      if (row.new_id !== null && (cache.studyChanges || !row.new_id.startsWith(studyChangePrefix)))
        cache.set.add(row.new_id);
      return;
    }
    if (row.source === 'study') {
      if (!cache.studyChanges) return;
      if (row.old_id !== null && row.old_session === studyChangeSession) cache.set.remove(row.old_id);
      if (row.new_id !== null && row.new_session === studyChangeSession) cache.set.add(row.new_id);
      return;
    }
    if (row.old_id !== null) cache.set.remove(row.old_id);
    if (row.new_id !== null) cache.set.add(row.new_id);
  }
  function consumeDeltas(): void {
    if (!digestCaches.size) return;
    let oldest = Infinity;
    for (const cache of digestCaches.values()) oldest = Math.min(oldest, cache.seq);
    if (!Number.isFinite(oldest)) return;
    const rows = readDeltaRows(repository, delta, oldest);
    if (!rows.length) return;
    for (const row of rows)
      for (const cache of digestCaches.values()) {
        if (row.seq <= cache.seq) continue;
        applyDelta(cache, row);
        cache.seq = row.seq;
      }
    let applied = Infinity;
    for (const cache of digestCaches.values()) applied = Math.min(applied, cache.seq);
    deleteDeltaRows(repository, delta, applied);
  }

  return {
    ids: (studyChanges: boolean): readonly string[] => read(studyChanges).ids,
    listing: (studyChanges: boolean, includeDiscarded = false) => {
      const { ids, retiredIds } = read(studyChanges, true, includeDiscarded);
      return { ids, retiredIds };
    },
    digest: (studyChanges: boolean, includeReceipts = false, includeDiscarded = false): string => {
      if (isInTransaction(repository)) return eventIdsDigest(read(studyChanges, includeReceipts, includeDiscarded).ids);
      const external = readDataVersion(repository);
      if (digestDataVersion !== external) {
        digestDataVersion = external;
        digestCaches.clear();
        const latest = maxDeltaSeq(repository, delta);
        if (latest) deleteDeltaRows(repository, delta, latest);
      }
      const key = `${studyChanges ? 's' : 'l'}${includeReceipts ? 'r' : '-'}${includeDiscarded ? 'd' : '-'}`;
      let cache = digestCaches.get(key);
      if (!cache) {
        cache = {
          studyChanges,
          receipts: includeReceipts,
          discarded: includeDiscarded,
          set: new EventIdSet(read(studyChanges, includeReceipts, includeDiscarded).ids),
          seq: maxDeltaSeq(repository, delta),
        };
        digestCaches.set(key, cache);
      }
      consumeDeltas();
      return cache.set.digest();
    },
  };
}

const stageOf = (state: any) => Number(state?.state ?? 0);
export function syncedReviewColumns(repository: Repository, after: any, referenceNow: number, dueAt: number) {
  const stage = stageOf(after);
  const learningStep = Math.max(0, Math.floor(Number(after?.learningStep ?? 0))) || 0;
  const dayLearning = syncedDayLearning(repository, stage, after, referenceNow, dueAt);
  return { stage, learningStep, dayLearning };
}
export function applyLeechEffect(repository: Repository, op: SyncOp, side: 'previous' | 'after' = 'after'): void {
  let effect;
  try {
    effect = JSON.parse(op.details)?.leechEffect;
  } catch {
    return;
  }
  const value = effect?.[side];
  if (
    typeof value?.tag !== 'boolean' ||
    ![0, 1].includes(value.reviewEnabled) ||
    ![0, 1].includes(value.pushEnabled) ||
    !Number.isSafeInteger(value.pushDueAt)
  )
    return;
  setNodeTag(repository, op.nodeId, 'leech', value.tag);
  if (effect.previous?.reviewEnabled !== effect.after?.reviewEnabled) {
    setReviewCardEnabled(repository, op.nodeId, value.reviewEnabled);
    setReadingStateEnabled(repository, op.nodeId, value.pushEnabled, value.pushDueAt);
    if (
      Number.isFinite(value.pushIntervalMs) &&
      value.pushIntervalMs >= 0 &&
      Number.isInteger(value.pushReps) &&
      value.pushReps >= 0 &&
      (value.pushLastReadAt === null || Number.isFinite(value.pushLastReadAt))
    ) {
      updateReadingProgress(repository, op.nodeId, value.pushIntervalMs, value.pushReps, value.pushLastReadAt);
    }
  }
}
function previousOperationAt(op: SyncOp): number | null {
  try {
    const state = JSON.parse(op.beforeState);
    if (!state || typeof state !== 'object') return null;
    const at =
      op.kind === 'fsrs'
        ? state.lastReviewAt
          ? new Date(state.lastReviewAt).getTime()
          : 0
        : Number(state.last_read_at || 0);
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

export function applySyncOps(
  repository: Repository,
  ops: SyncOp[],
  options: { clockToleranceMs?: number } = {},
): SyncApplyResult {
  if (!Array.isArray(ops) || ops.length > 5000) throw Error(t('同步数据无效。'));

  const clockLimit = Date.now() + Math.max(0, Number(options.clockToleranceMs ?? 2 * 60 * 1000));
  let applied = 0,
    skipped = 0,
    deferred = 0;

  const conflicts: SyncConflict[] = [];
  const recordConflict = (op: SyncOp, localAt: number, localState: unknown, reason: SyncConflict['reason']) => {
    const table = op.kind === 'fsrs' ? 'review_log' : 'reading_log';
    const row = readLatestLocalOp(repository, table, op.nodeId, localAt, op.id);
    conflicts.push({
      nodeId: op.nodeId,
      opId: op.id,
      opAt: op.reviewedAt,
      localAt,
      reason,
      incoming: op,
      local: row ? opRow(table, row) : null,
      localState,
    });
  };

  const fresh: SyncOp[] = [];
  let zonesChanged = false;
  repository.transaction(() => {
    for (const incoming of ops) {
      if (
        typeof incoming?.id !== 'string' ||
        !/^[\w:-]{8,80}$/.test(incoming.id) ||
        typeof incoming.nodeId !== 'string' ||
        !incoming.nodeId ||
        !Number.isFinite(incoming.reviewedAt) ||
        !['fsrs', 'reading', 'schedule', 'memory'].includes(incoming.kind) ||
        (incoming.kind === 'schedule' && !incoming.id.startsWith(studyChangePrefix)) ||
        (incoming.kind === 'memory' && !incoming.id.startsWith(MEMORY_EVENT_PREFIX))
      ) {
        skipped++;
        continue;
      }

      if (incoming.kind === 'memory') {
        if (
          applyMemoryOp(repository, incoming, () => {
            zonesChanged = true;
          }) === 'applied'
        )
          applied++;
        else skipped++;
        continue;
      }
      const key = pendingKey(incoming.id);
      const op = (repository.getSetting(key) as SyncOp | null) ?? incoming;
      const table = op.kind === 'fsrs' ? 'review_cards' : 'reading_state';
      const ready = isNodeStudyReady(repository, table, op.nodeId);
      if (!ready) {
        const purged = isPurgedForSync(repository, op.nodeId);
        if (purged) {
          rememberDiscardedStudyEvent(repository, op.id, op.nodeId);
          deleteSetting(repository, key);
          skipped++;
          continue;
        }
        insertPendingOpSetting(repository, key, JSON.stringify(op));
        deferred++;
        continue;
      }
      if (op.kind === 'fsrs') {
        const changes = insertReviewLog(
          repository,
          op.id,
          op.nodeId,
          op.reviewedAt,
          op.rating ?? 1,
          op.algorithmVersion || 'unknown',
          op.beforeState,
          op.afterState,
          op.details,
          op.undoneAt,
        );
        if (changes) {
          appendSyncOp(repository, 'review', op.id);
          fresh.push(op);
        } else if (op.undoneAt != null) {
          const updated = markReviewLogUndone(repository, op.id, op.undoneAt);
          if (updated) {
            touchSyncOp(repository, 'review', op.id);
            applied++;
          } else skipped++;
        } else skipped++;
      } else if (op.kind === 'reading') {
        const changes = insertReadingLog(
          repository,
          op.id,
          op.nodeId,
          op.reviewedAt,
          op.action || 'read',
          op.beforeState,
          op.afterState,
          op.undoneAt,
        );
        if (changes) {
          appendSyncOp(repository, 'reading', op.id);
          fresh.push(op);
        } else if (op.undoneAt != null) {
          const updated = markReadingLogUndone(repository, op.id, op.undoneAt);
          if (updated) {
            touchSyncOp(repository, 'reading', op.id);
            applied++;
          } else skipped++;
        } else skipped++;
      } else fresh.push(op);
      deleteSetting(repository, key);
    }
    fresh.sort((a, b) => a.reviewedAt - b.reviewedAt);
    const byNode = new Map<string, SyncOp[]>();
    for (const op of fresh) {
      const list = byNode.get(op.nodeId) || [];
      list.push(op);
      byNode.set(op.nodeId, list);
    }
    for (const [nodeId, nodeOps] of byNode) {
      for (let start = 0; start < nodeOps.length; ) {
        let end = start + 1;
        while (end < nodeOps.length && nodeOps[end].reviewedAt === nodeOps[start].reviewedAt) end++;
        if (end - start > 1) {
          const group = nodeOps.slice(start, end);

          if (group.every(op => op.kind !== 'schedule')) {
            group.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
            for (let index = 0; index < group.length; index++) nodeOps[start + index] = group[index];
          }
        }
        start = end;
      }
      for (const op of nodeOps) {
        if (op.undoneAt) continue;
        if (op.reviewedAt > clockLimit) {
          skipped++;
          continue;
        }
        if (op.kind === 'schedule') {
          const current = readSchedule(repository, nodeId);
          if (!current) {
            skipped++;
            continue;
          }
          let result;
          try {
            result = repository.transaction(() => applyStudyChange(repository, op, current));
          } catch {
            skipped++;
            continue;
          }
          if (result.status === 'applied') applied++;
          else if (result.status === 'conflict') {
            conflicts.push({
              nodeId,
              opId: op.id,
              opAt: op.reviewedAt,
              localAt: result.local.reviewedAt,
              reason: 'diverged',
              incoming: op,
              local: result.local,
              localState: current,
            });
          } else skipped++;
          continue;
        }
        let after: any;
        try {
          after = JSON.parse(op.afterState);
        } catch {
          // 畸形 JSON 交由下方类型检查跳过
        }
        if (!after || typeof after !== 'object' || Array.isArray(after)) {
          skipped++;
          continue;
        }
        const base = previousOperationAt(op);
        if (op.kind === 'fsrs') {
          const card = readReviewCard(repository, nodeId);
          if (!card) continue;
          const current = JSON.parse(String(card.state));
          const last = current?.lastReviewAt ? new Date(current.lastReviewAt).getTime() : 0;
          if (op.reviewedAt <= last) {
            recordConflict(op, last, current, 'older');
            continue;
          }
          if (base !== null && base < last) recordConflict(op, last, current, 'diverged');

          const dueAt = after.dueAt
            ? new Date(after.dueAt).getTime()
            : after.due
              ? new Date(after.due).getTime()
              : op.reviewedAt;
          const cols = syncedReviewColumns(repository, after, op.reviewedAt, dueAt);
          updateReviewCard(
            repository,
            nodeId,
            op.afterState,
            cols.stage,
            dueAt,
            cols.dayLearning,
            cols.learningStep,
            op.algorithmVersion || 'ts-fsrs/6.0.0:FSRS-7',
            Date.now(),
          );
          applyLeechEffect(repository, op);
          applied++;
        } else {
          const reading = readReadingState(repository, nodeId);
          if (!reading) continue;
          const last = Number(reading.last_read_at || 0);
          if (op.reviewedAt <= last) {
            recordConflict(op, last, reading, 'older');
            continue;
          }
          if (base !== null && base < last) recordConflict(op, last, reading, 'diverged');
          updateReadingState(
            repository,
            nodeId,
            after.due_at ?? op.reviewedAt,
            after.interval_ms ?? 0,
            after.reps ?? 0,
            after.last_read_at ?? op.reviewedAt,
            after.enabled ?? 1,
            after.reading_position ?? null,
          );
          applied++;
        }
      }
    }
    for (const conflict of conflicts) repository.sync.rememberScheduleConflict(conflict);
  });
  return { applied, skipped, deferred, conflicts, ...(zonesChanged ? { zonesChanged: true } : {}) };
}

export function replayPendingSyncOps(repository: Repository, options?: { clockToleranceMs?: number }): SyncApplyResult {
  repository.transaction(() => {
    const discarded = deleteDiscardedPendingSettings(repository);
    for (const row of discarded) rememberDiscardedStudyEvent(repository, String(row.id), String(row.node_id));
  });
  const rows = readPendingSyncOps(repository);
  return applySyncOps(
    repository,
    rows.map(row => JSON.parse(String(row.value))),
    options,
  );
}
