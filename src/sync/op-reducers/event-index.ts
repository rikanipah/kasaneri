/** 事件编号集合摘要与兼容旧端的索引比较。 */
import { createHash } from 'node:crypto';
import type { StatementSync } from 'node:sqlite';
import { getRustCore } from '../../core/rust-core';

export function readEventIds(statement: StatementSync, ...args: string[]): string[] {
  statement.setReturnArrays(true);
  try {
    const rows = statement.all(...args) as Array<unknown>;
    return rows.map(row => String(Array.isArray(row) ? row[0] : ''));
  } finally {
    statement.setReturnArrays(false);
  }
}

export function eventIdsDigest(ids: readonly string[]): string {
  const core = getRustCore();
  if (core && typeof core.syncEventIdsDigest === 'function') {
    return core.syncEventIdsDigest(JSON.stringify(ids));
  }
  return createHash('sha256')
    .update(JSON.stringify([...new Set(ids)].sort()))
    .digest('hex');
}

export class EventIdSet {
  private ids: string[] = [];
  private counts = new Map<string, number>();
  private body: Buffer = Buffer.alloc(0);
  private len = 0;
  private offsets: Uint32Array = new Uint32Array(0);
  private cached: string | undefined;
  private dirty = true;

  constructor(ids: readonly string[] = []) {
    this.reset(ids);
  }

  reset(ids: readonly string[]): void {
    const counts = new Map<string, number>();
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    this.ids = [...counts.keys()].sort();
    this.counts = counts;
    const joined = '[' + this.ids.map(id => JSON.stringify(id)).join(',') + ']';
    this.body = Buffer.from(joined);
    this.len = this.body.length;

    const offsets = new Uint32Array(this.ids.length + 1);
    let at = 1;
    for (let i = 0; i < this.ids.length; i++) {
      offsets[i] = at;
      at += Buffer.byteLength(JSON.stringify(this.ids[i])) + 1;
    }
    offsets[this.ids.length] = this.len - 1;
    this.offsets = offsets;
    this.cached = undefined;
    this.dirty = false;
  }

  add(id: string): void {
    const count = this.counts.get(id);
    if (count !== undefined) {
      this.counts.set(id, count + 1);
      return;
    }
    this.counts.set(id, 1);
    const at = this.lowerBound(id);
    this.ids.splice(at, 0, id);
    this.insertAt(at, id);
    this.dirty = true;
  }

  remove(id: string): void {
    const count = this.counts.get(id);
    if (count === undefined) return;
    if (count > 1) {
      this.counts.set(id, count - 1);
      return;
    }
    this.counts.delete(id);
    const at = this.lowerBound(id);
    if (this.ids[at] !== id) return;
    this.ids.splice(at, 1);
    this.removeAt(at);
    this.dirty = true;
  }

  digest(): string {
    if (this.cached !== undefined && !this.dirty) return this.cached;
    return (this.cached = createHash('sha256').update(this.body.subarray(0, this.len)).digest('hex'));
  }

  private insertAt(at: number, id: string): void {
    const piece = Buffer.from(JSON.stringify(id));

    if (this.ids.length === 1) {
      const off = 1,
        span = piece.length;
      if (this.len + span > this.body.length) {
        const grown = Buffer.alloc(Math.max(this.body.length * 2, this.len + span));
        this.body.copy(grown, 0, 0, this.len);
        this.body = grown;
      }
      this.body.copyWithin(off + span, off, this.len);
      piece.copy(this.body, off);
      this.len += span;
      const offsets = new Uint32Array(2);
      offsets[0] = off;
      offsets[1] = this.len - 1;
      this.offsets = offsets;
      return;
    }
    const last = at === this.ids.length - 1;
    const span = piece.length + 1;
    const off = this.offsets[at];
    if (this.len + span > this.body.length) {
      const grown = Buffer.alloc(Math.max(this.body.length * 2, this.len + span));
      this.body.copy(grown, 0, 0, this.len);
      this.body = grown;
    }
    this.body.copyWithin(off + span, off, this.len);
    if (last) this.body.write(',', off);
    piece.copy(this.body, last ? off + 1 : off);
    if (!last) this.body.write(',', off + piece.length);
    this.len += span;
    const n = this.ids.length;
    let offsets = this.offsets;
    if (offsets.length < n + 1) {
      const grown = new Uint32Array(n + 1);
      grown.set(offsets);
      offsets = this.offsets = grown;
    }
    offsets.copyWithin(at + 1, at, n);
    offsets[at] = last ? off + 1 : off;
    for (let j = at + 1; j <= n; j++) offsets[j] += span;
  }

  private removeAt(at: number): void {
    const offsets = this.offsets;
    const n = this.ids.length + 1;
    const start = at === n - 1 && n > 1 ? offsets[at] - 1 : offsets[at];
    const span = offsets[at + 1] - start;
    this.body.copyWithin(start, start + span, this.len);
    this.len -= span;
    offsets.copyWithin(at, at + 1, n + 1);
    for (let j = at; j < n; j++) offsets[j] -= span;
    this.offsets = offsets.subarray(0, n);
  }

  private lowerBound(id: string): number {
    let low = 0,
      high = this.ids.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.ids[middle]! < id) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

export function eventIndexReply(ids: string[], knownDigest: unknown, requestBuckets = false) {
  const reply =
    typeof knownDigest === 'string' ? eventIndexDigestReply(eventIdsDigest(ids), knownDigest, requestBuckets) : null;
  return reply ?? { ids, scheduleChoices: 2 };
}

export function eventIndexDigestReply(digest: string, knownDigest: string, requestBuckets = false) {
  if (digest === knownDigest) return { unchanged: true, digest, scheduleChoices: 2 };
  if (requestBuckets) return { bucketRetry: true, scheduleChoices: 2 };
  return null;
}

export type EventIndexListing = { ids: readonly string[]; retiredIds?: readonly string[] };
type EventIndexResponse = Partial<EventIndexListing> & { unchanged?: boolean; digest?: string };

export function eventIndexDifference(
  ours: readonly string[],
  digest: string,
  reply: EventIndexResponse,
  retired: readonly string[] = [],
  allowDiscarded = false,
) {
  if (reply.unchanged === true && reply.digest === digest) return { toFetch: [], toSend: [] };
  if (!Array.isArray(reply.ids) || !reply.ids.every(id => typeof id === 'string'))
    throw Error('Invalid event index response');
  const peer = new Set(reply.ids),
    local = new Set(ours);
  if (
    reply.retiredIds !== undefined &&
    (!Array.isArray(reply.retiredIds) ||
      !reply.retiredIds.every(
        id =>
          typeof id === 'string' &&
          (id.startsWith('memory:') || (allowDiscarded && /^[\w:-]{8,80}$/.test(id))) &&
          peer.has(id),
      ))
  )
    throw Error('Invalid event index response');
  const peerRetired = new Set(reply.retiredIds),
    localRetired = new Set(retired);
  return {
    toFetch: [...peer].filter(id => !local.has(id) && !peerRetired.has(id)),
    toSend: [...local].filter(id => !peer.has(id) && !localRetired.has(id)),
  };
}

const EVENT_BUCKETS = 64;

function eventBucket(id: string): number {
  let hash = 2166136261;
  for (let i = 0; i < id.length; i++) hash = Math.imul(hash ^ id.charCodeAt(i), 16777619);
  return (hash ^ (hash >>> 16)) & (EVENT_BUCKETS - 1);
}

export function eventBucketDigests(ids: readonly string[]): string[] {
  const buckets = Array.from({ length: EVENT_BUCKETS }, (): string[] => []);
  for (const id of new Set(ids)) buckets[eventBucket(id)].push(id);
  return buckets.map(bucket => createHash('sha256').update(JSON.stringify(bucket.sort())).digest('hex'));
}

type BucketReply = EventIndexListing & { changedBuckets: number[]; scheduleChoices: 2 };

export function eventBucketReply(
  ids: readonly string[],
  known: unknown,
  retiredIds?: readonly string[],
): BucketReply | null {
  if (
    !Array.isArray(known) ||
    known.length !== EVENT_BUCKETS ||
    !known.every(digest => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest))
  )
    return null;
  const changedBuckets = eventBucketDigests(ids).flatMap((digest, index) => (digest === known[index] ? [] : [index]));
  if (!changedBuckets.length) return { changedBuckets, ids: [], scheduleChoices: 2 };
  const changed = new Set(changedBuckets);

  const inChangedBucket = (id: string) => changed.has(eventBucket(id));
  const retired = retiredIds?.filter(inChangedBucket);
  return {
    changedBuckets,
    ids: ids.filter(inChangedBucket),
    scheduleChoices: 2,
    ...(retired?.length ? { retiredIds: retired } : {}),
  };
}

export function eventBucketDifference(
  ours: readonly string[],
  reply: EventIndexResponse & { changedBuckets?: unknown },
  retired: readonly string[] = [],
  allowDiscarded = false,
) {
  if (reply.changedBuckets === undefined)
    return eventIndexDifference(ours, '', { ids: reply.ids, retiredIds: reply.retiredIds }, retired, allowDiscarded);
  const buckets = reply.changedBuckets;
  if (
    !Array.isArray(buckets) ||
    buckets.length > EVENT_BUCKETS ||
    !buckets.every(bucket => Number.isInteger(bucket) && bucket >= 0 && bucket < EVENT_BUCKETS)
  )
    throw Error('Invalid event index response');
  const changed = new Set(buckets);
  if (
    changed.size !== buckets.length ||
    !Array.isArray(reply.ids) ||
    !reply.ids.every(id => typeof id === 'string' && changed.has(eventBucket(id)))
  )
    throw Error('Invalid event index response');
  return eventIndexDifference(
    changed.size ? ours.filter(id => changed.has(eventBucket(id))) : [],
    '',
    { ids: reply.ids, retiredIds: reply.retiredIds },
    retired,
    allowDiscarded,
  );
}
