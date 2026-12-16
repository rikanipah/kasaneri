/** 纯数值优先级钳制、祖先链继承与对数幂次桶权重计算。 */

export type RegularPriority = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9;
export type PriorityLevel = 0 | RegularPriority;

export const DEFAULT_PRIORITY: RegularPriority = 5;

/** 将任意输入钳制为合法的 0..9 整数优先级。 */
export function clampPriority(val: unknown, fallback: PriorityLevel = DEFAULT_PRIORITY): PriorityLevel {
  if (typeof val !== 'number' || !Number.isFinite(val)) return fallback;
  const rounded = Math.round(val);
  if (rounded <= 0) return 0;
  if (rounded >= 9) return 9;
  return rounded as PriorityLevel;
}

/** 沿祖先链（从当前节点到根节点）取首个非 null/undefined 的有效优先级。 */
export function inheritPriority(
  chain: ReadonlyArray<number | null | undefined>,
  fallback: PriorityLevel = DEFAULT_PRIORITY,
): PriorityLevel {
  for (const val of chain) {
    if (val !== null && val !== undefined && Number.isFinite(val)) {
      return clampPriority(val, fallback);
    }
  }
  return fallback;
}

/**
 * 计算常规优先级桶（1..9）的轮盘赌权重：
 * w(p, R) = (10 - p)^(ln(max(1, R)) / ln 9)。
 * 当 R = 1 时所有桶等权；当 R = 9 时最高常规优先(1)与最低(9)权重比为 9:1。
 */
export function priorityBucketWeight(priority: RegularPriority, priorityRatio: number): number {
  const ratio = Number.isFinite(priorityRatio) ? Math.max(1, priorityRatio) : 1;
  if (ratio <= 1) return 1;
  const exponent = Math.log(ratio) / Math.log(9);
  return (10 - priority) ** exponent;
}
