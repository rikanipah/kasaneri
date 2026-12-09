/**
 * 复习间隔随机抖动（fuzz）纯函数计算模块。
 * 对齐 Anki main 的 states/fuzz.rs；这里不碰仓储、不碰状态，只有数字进数字出。
 */

export function fuzzDelta(interval: number): number {
  if (!(interval >= 2.5)) return 0;
  return (
    1 +
    0.15 * Math.max(0, Math.min(interval, 7) - 2.5) +
    0.1 * Math.max(0, Math.min(interval, 20) - 7) +
    0.05 * Math.max(0, interval - 20)
  );
}

export function fuzzBounds(interval: number): [number, number] {
  const delta = fuzzDelta(interval);
  return [Math.round(interval - delta), Math.round(interval + delta)];
}

export function constrainedFuzzBounds(interval: number, minimum: number, maximum: number): [number, number] {
  const min = Math.min(minimum, maximum);
  const clamped = Math.min(Math.max(interval, min), maximum);
  let [lower, upper] = fuzzBounds(clamped);
  lower = Math.min(Math.max(lower, min), maximum);
  upper = Math.min(Math.max(upper, min), maximum);
  if (upper === lower && upper > 2 && upper < maximum) upper = lower + 1;
  return [lower, upper];
}

export function minimumReviewFuzzInterval(interval: number, previous: number, maximum: number): number {
  const rounded = Math.round(interval);
  const [, upper] = constrainedFuzzBounds(interval, 1, maximum);
  if (rounded > previous) return previous + 1;
  if (previous <= upper) return previous;
  return 0;
}

export function stableRandom(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  let a = (hash + 1831565813) >>> 0;
  let t = Math.imul(a ^ (a >>> 15), a | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
