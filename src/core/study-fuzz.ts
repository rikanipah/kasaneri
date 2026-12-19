/**
 * 学习间隔随机抖动（fuzz）纯函数计算模块。
 * 对齐 Anki main 的 states/fuzz.rs；这里不碰仓储、不碰状态，只有数字进数字出。
 */

import { offsetStudyDayStart } from './study-day';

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
  const candidates: { offset: number; weight: number; pressure: number }[] = [];
  let lightest = Infinity;
  let total = 0;
  for (let offset = lower; offset <= upper; offset++) {
    const loaded = loadAt(offset);
    const due = excludedDay === offset ? Math.max(0, loaded - 1) : loaded;
    let weight = due === 0 ? 1 : Math.pow(1 / due, 2.15) * Math.pow(1 / Math.max(1, offset), 3);
    let capacity = 1;
    if (Array.isArray(easyDays) && easyDays.length === 7) {
      const weekday = (new Date(offsetStudyDayStart(baseNow, hour, offset)).getDay() + 6) % 7;
      const mult = Number(easyDays[weekday]);
      if (Number.isFinite(mult) && mult > 0) {
        capacity = mult;
        weight *= mult;
      }
    }
    if (relatedOffsets.length > 0) {
      let minDiff = Infinity;
      for (const relDay of relatedOffsets) {
        const diff = Math.abs(offset - relDay);
        if (diff < minDiff) minDiff = diff;
      }
      if (minDiff === 0) weight *= 0.15;
      else if (minDiff <= 5) weight *= 0.45;
    }
    // 轻松日按相对容量衡量加入本卡后的压力，不设绝对休息日。
    const pressure = (due + 1) / capacity;
    lightest = Math.min(lightest, pressure);
    candidates.push({ offset, weight, pressure });
    total += weight;
  }
  if (total <= 0) return ideal;
  const seed = String(nodeId) + '|' + String(reps) + '|' + String(ideal);
  const choose = (limit: number, sum: number, random: number) => {
    let pick = random * sum;
    let last = candidates[0];
    for (const candidate of candidates) {
      if (candidate.pressure > limit) continue;
      last = candidate;
      pick -= candidate.weight;
      if (pick <= 0) break;
    }
    return last;
  };
  const regular = choose(Infinity, total, stableRandom(seed));
  // 同批窄窗卡已先落日。仅在常规结果比最轻日多出超过一张的压力时纠偏。
  // 最轻日并列时仍按原间隔、关联卡偏好及稳定种子抽取。单卡评价沿用常规结果。
  if (batchSize <= 1 || regular.pressure <= lightest + 1) return regular.offset;
  let sum = 0;
  for (const candidate of candidates) if (candidate.pressure === lightest) sum += candidate.weight;
  return choose(lightest, sum, stableRandom(seed + '|spread')).offset;
}
