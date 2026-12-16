/** 原生纯数值毫秒级 FSRS 复习队列与待办阅读队列组装器。 */
import { type PriorityLevel, type RegularPriority, priorityBucketWeight } from './priority-rules';
import { disperseByAncestorPath } from './tree-interleave';

export interface ReviewPriorityEntry {
  id: string;
  priority: PriorityLevel;
  pathIds?: readonly string[];
  retrievability: number;
}

export interface ReadingPriorityEntry {
  id: string;
  priority: PriorityLevel;
  pathIds?: readonly string[];
  dueAtMs: number;
  nextAtMs: number;
  intervalMs?: number | null;
}

export interface ReviewQueueOptions {
  priorityRatio?: number;
  disperse?: boolean;
  random?: () => number;
}

export interface ReadingQueueOptions {
  nowMs: number;
  initialIntervalMs: number;
  priorityRatio?: number;
  disperse?: boolean;
  random?: () => number;
}

function compareLexPath(a: readonly string[] | undefined, b: readonly string[] | undefined): number {
  const pa = a ?? [];
  const pb = b ?? [];
  const len = Math.min(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if (pa[i] !== pb[i]) return pa[i] < pb[i] ? -1 : 1;
  }
  return pa.length - pb.length;
}

function sampleWeightedBuckets<T>(
  buckets: Map<RegularPriority, T[]>,
  priorityRatio: number,
  random: () => number,
): T[] {
  const active: Array<{ priority: RegularPriority; items: T[]; cursor: number; weight: number }> = [];
  for (let p = 1 as RegularPriority; p <= 9; p = (p + 1) as RegularPriority) {
    const items = buckets.get(p);
    if (items && items.length > 0) {
      active.push({
        priority: p,
        items,
        cursor: 0,
        weight: priorityBucketWeight(p, priorityRatio),
      });
    }
  }
  const output: T[] = [];
  while (active.length > 0) {
    if (active.length === 1) {
      const only = active[0];
      while (only.cursor < only.items.length) output.push(only.items[only.cursor++]);
      break;
    }
    let totalWeight = 0;
    for (const bucket of active) totalWeight += bucket.weight;
    const roll = random() * totalWeight;
    let cumulative = 0;
    let pickedIdx = active.length - 1;
    for (let i = 0; i < active.length; i++) {
      cumulative += active[i].weight;
      if (roll < cumulative) {
        pickedIdx = i;
        break;
      }
    }
    const picked = active[pickedIdx];
    output.push(picked.items[picked.cursor++]);
    if (picked.cursor >= picked.items.length) active.splice(pickedIdx, 1);
  }
  return output;
}

/** 组装 FSRS 复习队列：p=0 绝对优先直通，p∈[1..9] 按可提取性升序→可选子树打散→加权轮盘赌抽样。 */
export function assembleReviewPriorityQueue<T extends ReviewPriorityEntry>(
  entries: readonly T[],
  options: ReviewQueueOptions = {},
): T[] {
  if (entries.length === 0) return [];
  const priorityRatio = options.priorityRatio ?? 1;
  const disperse = options.disperse ?? true;
  const random = options.random ?? Math.random;

  const absBucket: T[] = [];
  const regularBuckets = new Map<RegularPriority, T[]>();
  for (const entry of entries) {
    if (entry.priority === 0) {
      absBucket.push(entry);
    } else {
      let bucket = regularBuckets.get(entry.priority);
      if (!bucket) {
        bucket = [];
        regularBuckets.set(entry.priority, bucket);
      }
      bucket.push(entry);
    }
  }

  absBucket.sort((a, b) => a.retrievability - b.retrievability || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const absOrdered = disperse ? disperseByAncestorPath(absBucket) : absBucket;

  for (const [p, bucket] of regularBuckets) {
    bucket.sort((a, b) => a.retrievability - b.retrievability || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (disperse) regularBuckets.set(p, disperseByAncestorPath(bucket));
  }

  return [...absOrdered, ...sampleWeightedBuckets(regularBuckets, priorityRatio, random)];
}

/** 组装待办阅读队列：直接基于毫秒时间戳计算超期压力比，稳定预排后可选打散并按权重轮盘赌出队。 */
export function assembleReadingPriorityQueue<T extends ReadingPriorityEntry>(
  entries: readonly T[],
  options: ReadingQueueOptions,
): T[] {
  if (entries.length === 0) return [];
  const { nowMs, initialIntervalMs } = options;
  const priorityRatio = options.priorityRatio ?? 1;
  const disperse = options.disperse ?? true;
  const random = options.random ?? Math.random;
  const minInterval = Math.max(1, initialIntervalMs);

  const pressureOf = (entry: T): number => {
    const overdue = Math.max(0, nowMs - entry.dueAtMs);
    const denom = Math.max(minInterval, entry.intervalMs ?? 0);
    return overdue / denom;
  };

  const compareReading = (a: T, b: T): number =>
    pressureOf(b) - pressureOf(a) ||
    a.dueAtMs - b.dueAtMs ||
    compareLexPath(a.pathIds, b.pathIds) ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) ||
    a.nextAtMs - b.nextAtMs;

  const absBucket: T[] = [];
  const regularBuckets = new Map<RegularPriority, T[]>();
  for (const entry of entries) {
    if (entry.priority === 0) {
      absBucket.push(entry);
    } else {
      let bucket = regularBuckets.get(entry.priority);
      if (!bucket) {
        bucket = [];
        regularBuckets.set(entry.priority, bucket);
      }
      bucket.push(entry);
    }
  }

  absBucket.sort(compareReading);
  const absOrdered = disperse ? disperseByAncestorPath(absBucket) : absBucket;

  for (const [p, bucket] of regularBuckets) {
    bucket.sort(compareReading);
    if (disperse) regularBuckets.set(p, disperseByAncestorPath(bucket));
  }

  return [...absOrdered, ...sampleWeightedBuckets(regularBuckets, priorityRatio, random)];
}
