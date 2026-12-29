/** 学习间隔三层分离：算法间隔、调整因素与实际间隔的纯日期语义（由共享 Rust 核心 kn-domain 统一实现）。 */
import { callRustDomain } from './rust-core';
import { hostTimeZone } from './study-day';

export const STUDY_INTERVAL_DAY_MS = 86400000;

/** 算法间隔层：核心排程算法直接算出的理想间隔与取整后的算法学习日。 */
export interface AlgorithmIntervalLayer {
  /** 未取整算法间隔（学习日，可保留小数），供算法内部继续迭代增长。 */
  readonly algorithmIntervalDays: number;
  /** 四舍五入并限制在安全范围内的整数算法学习日，供排序比较与计算算法到期日。 */
  readonly algorithmDays: number;
  /** 算法到期日（学习日起点毫秒）；逾期天数与相对逾期率只看它。 */
  readonly algorithmDueAt: number;
}

/** 评分与重排按相同字段顺序保存算法层，避免接收端重排凭空制造状态分歧。 */
export function algorithmStateFields(layer: AlgorithmIntervalLayer) {
  return {
    algorithmIntervalDays: layer.algorithmIntervalDays,
    algorithmRoundedDays: layer.algorithmDays,
    algorithmDueAt: new Date(layer.algorithmDueAt).toISOString(),
  };
}

/** 实际间隔层：叠加 fuzz、轻松日、负载均衡等调整因素后真正落定的整数学习日。 */
export interface ActualIntervalLayer {
  readonly actualDays: number;
  /** 实际到期日（学习日起点毫秒）；出队、出卡与入队可见性只看它。 */
  readonly actualDueAt: number;
}

/** 三层间隔解析结果。 */
export interface ThreeLayerInterval {
  readonly algorithm: AlgorithmIntervalLayer;
  readonly actual: ActualIntervalLayer;
  /** 是否存在可分离的算法与实际记录；历史旧状态无法分离时为 false。 */
  readonly separated: boolean;
}

export interface ResolveThreeLayerIntervalInput {
  /** 排程起算时刻（正常评价为评价时刻，批量重排为上次复习时刻）。 */
  readonly baseNow: number;
  readonly dayStartHour: number;
  /** 算法直接给出的理想间隔（学习日，可含小数）。 */
  readonly algorithmIntervalDays: number;
  /** 调整因素综合后真正落定的整数学习日。 */
  readonly actualDays: number;
  readonly minimumDays?: number;
  readonly maximumDays?: number;
  /** 新卡首次等待允许为 0 天。 */
  readonly allowZeroDays?: boolean;
}

export function roundAlgorithmDays(
  algorithmIntervalDays: number,
  minimumDays = 1,
  maximumDays = Number.POSITIVE_INFINITY,
  allowZeroDays = false,
): number {
  return callRustDomain<number>('roundAlgorithmDays', {
    algorithmIntervalDays: Number.isFinite(algorithmIntervalDays) ? algorithmIntervalDays : null,
    minimumDays: Number.isFinite(minimumDays) ? Math.trunc(minimumDays) : 1,
    maximumDays: Number.isFinite(maximumDays) ? Math.trunc(maximumDays) : null,
    allowZeroDays,
  });
}

/** 由算法间隔与调整后的实际整数学习日同时生成算法到期日与实际到期日。 */
export function resolveThreeLayerInterval(input: ResolveThreeLayerIntervalInput): ThreeLayerInterval {
  return callRustDomain<ThreeLayerInterval>('resolveThreeLayerInterval', {
    baseNow: Math.trunc(input.baseNow),
    dayStartHour: Math.max(0, Math.min(23, Math.trunc(input.dayStartHour))),
    algorithmIntervalDays: input.algorithmIntervalDays,
    actualDays: input.actualDays,
    minimumDays:
      input.minimumDays !== undefined && Number.isFinite(input.minimumDays) ? Math.trunc(input.minimumDays) : null,
    maximumDays:
      input.maximumDays !== undefined && Number.isFinite(input.maximumDays) ? Math.trunc(input.maximumDays) : null,
    allowZeroDays: Boolean(input.allowZeroDays),
    tz: hostTimeZone(),
  });
}

/** 入队/出卡门槛只看实际到期日。 */
export function isVisibleByActualDue(
  now: number,
  interval: { readonly actual: Pick<ActualIntervalLayer, 'actualDueAt'> },
): boolean {
  return now >= interval.actual.actualDueAt;
}

/** 逾期学习日数只看算法到期日；实际到期日被延后时，超出算法到期日的天数同样计入逾期。 */
export function algorithmOverdueDays(
  now: number,
  interval: { readonly algorithm: Pick<AlgorithmIntervalLayer, 'algorithmDueAt'> },
  dayStartHour: number,
): number {
  const algorithmDueAt = interval.algorithm.algorithmDueAt;
  if (!Number.isFinite(algorithmDueAt) || !Number.isFinite(now)) return 0;
  return callRustDomain<number>('algorithmOverdueDays', {
    nowMs: Math.trunc(now),
    algorithmDueAt: Math.trunc(algorithmDueAt),
    hour: Math.max(0, Math.min(23, Math.trunc(dayStartHour))),
    tz: hostTimeZone(),
  });
}

/** 相对逾期率 = 已逾期学习日数 ÷ 算法间隔整数学习日数；未超过算法到期日为 0。 */
export function relativeOverdueRate(
  now: number,
  interval: { readonly algorithm: Pick<AlgorithmIntervalLayer, 'algorithmDueAt' | 'algorithmDays'> },
  dayStartHour: number,
): number {
  const denominator = interval.algorithm.algorithmDays;
  const algorithmDueAt = interval.algorithm.algorithmDueAt;
  if (!(denominator > 0) || !Number.isFinite(algorithmDueAt) || !Number.isFinite(now)) return 0;
  return callRustDomain<number>('relativeOverdueRate', {
    nowMs: Math.trunc(now),
    algorithmDueAt: Math.trunc(algorithmDueAt),
    algorithmDays: Math.trunc(denominator),
    hour: Math.max(0, Math.min(23, Math.trunc(dayStartHour))),
    tz: hostTimeZone(),
  });
}

export interface ReviewIntervalStateLike {
  scheduledDays?: unknown;
  finalIntervalDays?: unknown;
  algorithmIntervalDays?: unknown;
  algorithmRoundedDays?: unknown;
  algorithmDueAt?: unknown;
  lastReviewAt?: unknown;
}

function normalizeAnyTime(value: unknown): unknown {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  return value ?? null;
}

/**
 * 从复习卡 state JSON 解析三层间隔。
 * 旧状态缺少 finalIntervalDays 且没有显式算法字段时无法区分算法与实际，返回 null 由调用方回退旧口径。
 */
export function reviewStateInterval(
  state: ReviewIntervalStateLike | null | undefined,
  actualDueAtMs: number,
  dayStartHour: number,
  maximumDays: number,
  lastReviewAtMs?: number,
): ThreeLayerInterval | null {
  if (!state || typeof state !== 'object') return null;
  return callRustDomain<ThreeLayerInterval | null>('reviewStateInterval', {
    state: {
      scheduledDays: state.scheduledDays ?? null,
      finalIntervalDays: state.finalIntervalDays ?? null,
      algorithmIntervalDays: state.algorithmIntervalDays ?? null,
      algorithmRoundedDays: state.algorithmRoundedDays ?? null,
      algorithmDueAt: normalizeAnyTime(state.algorithmDueAt),
      lastReviewAt: normalizeAnyTime(state.lastReviewAt),
    },
    actualDueAtMs: Math.trunc(actualDueAtMs),
    hour: Math.max(0, Math.min(23, Math.trunc(dayStartHour))),
    maximumDays: Number.isFinite(maximumDays) ? maximumDays : null,
    lastReviewAtMs: lastReviewAtMs !== undefined && Number.isFinite(lastReviewAtMs) ? Math.trunc(lastReviewAtMs) : null,
    tz: hostTimeZone(),
  });
}

/**
 * 待办读完：算法间隔（毫秒，可含未取整小数天）留给后续增长；
 * 实际到期日四舍五入到整数学习日、最短 1 天，不足 1 天时按毫秒偏移，新卡首次等待可为 0 天。
 */
export function resolveReadingReadInterval(
  now: number,
  dayStartHour: number,
  algorithmIntervalMs: number,
): ThreeLayerInterval {
  return callRustDomain<ThreeLayerInterval>('resolveReadingReadInterval', {
    nowMs: Math.trunc(now),
    hour: Math.max(0, Math.min(23, Math.trunc(dayStartHour))),
    algorithmIntervalMs: Number.isFinite(algorithmIntervalMs) ? algorithmIntervalMs : 0,
    tz: hostTimeZone(),
  });
}
