/** 增量同步事件索引读取器与增量摘要缓存。 */
import type { Repository } from '../../core/model';
import {
  deleteDeltaRows,
  installEventIndexDelta,
  installEventIndexRevision,
  installEventIndexTriggers,
  isInTransaction,
  maxDeltaSeq,
  readDataVersion,
  readDeltaRows,
  readDiscardedEventIds,
  readEventIndexRevision,
  readHistoryEventIds,
} from '../store';
import { EventIdSet, eventIdsDigest } from './event-index';
import { memoryEventIds, retiredMemoryEventIds } from './memory-ops';
import { studyChangePrefix, studyChangeSession } from './study-changes';
import { prioritySession } from './priority-history';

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
      if (row.old_id !== null && (row.old_session === studyChangeSession || row.old_session === prioritySession))
        cache.set.remove(row.old_id);
      if (row.new_id !== null && (row.new_session === studyChangeSession || row.new_session === prioritySession))
        cache.set.add(row.new_id);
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
