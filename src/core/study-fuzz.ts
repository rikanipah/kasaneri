/**
 * 学习间隔随机抖动（fuzz）与负载均衡选日纯函数计算模块（由共享 Rust 核心 kn-fsrs6 / kn-domain 统一实现）。
 */
import { callRustDomain, requireRustCore } from './rust-core';
import { hostTimeZone } from './study-day';

export function fuzzDelta(interval: number): number {
  return requireRustCore().fuzzDelta(interval);
}

export function fuzzBounds(interval: number): [number, number] {
  if (!Number.isFinite(interval)) return [NaN, NaN];
  const b = requireRustCore().fuzzBounds(interval);
  return [b.lower, b.upper];
}

export function constrainedFuzzBounds(interval: number, minimum: number, maximum: number): [number, number] {
  if (!Number.isFinite(interval)) return [NaN, NaN];
  const safeMin = Number.isSafeInteger(minimum) ? minimum : Math.trunc(minimum);
  const safeMax = Number.isSafeInteger(maximum) ? maximum : Number.isFinite(maximum) ? Math.trunc(maximum) : 36500;
  const b = requireRustCore().constrainedFuzzBounds(interval, safeMin, safeMax);
  return [b.lower, b.upper];
}

export function stableRandom(seed: string): number {
  return requireRustCore().stableRandom(seed);
}

/** 以同一稳定种子按候选负载、星期容量和关联卡距离抽日。只有批量重排需要二次纠偏。 */
export function balancedReviewDay(input: {
  nodeId: string;
  easyDays: readonly number[];
  lower: number;
  upper: number;
  baseNow: number;
  hour: number;
  reps: number;
  ideal: number;
  excludedDay: number | null;
  relatedOffsets: readonly number[];
  batchSize: number;
  loadAt: (offset: number) => number;
}): number {
  const { nodeId, easyDays, lower, upper, baseNow, hour, reps, ideal, excludedDay, relatedOffsets, batchSize, loadAt } =
    input;
  if (upper < lower) return ideal;
  const loads: number[] = [];
  for (let offset = lower; offset <= upper; offset++) {
    loads.push(loadAt(offset));
  }
  return callRustDomain<number>('balancedReviewDay', {
    nodeId: String(nodeId),
    easyDays: Array.isArray(easyDays) ? [...easyDays] : [],
    lower: Math.trunc(lower),
    upper: Math.trunc(upper),
    baseNow: Math.trunc(baseNow),
    hour: Math.max(0, Math.min(23, Math.trunc(hour))),
    reps: Math.trunc(reps),
    ideal: Math.trunc(ideal),
    excludedDay: excludedDay !== null && Number.isFinite(excludedDay) ? Math.trunc(excludedDay) : null,
    relatedOffsets: relatedOffsets.map(v => Math.trunc(v)),
    batchSize: Math.max(0, Math.trunc(batchSize)),
    loads,
    tz: hostTimeZone(),
  });
}
