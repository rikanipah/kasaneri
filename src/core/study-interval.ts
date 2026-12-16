/** 学习间隔三层分离：算法间隔、调整因素与实际间隔的纯日期语义。 */
import { offsetStudyDayStart, studyDayInterval } from './study-day';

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
  const floor = allowZeroDays ? Math.max(0, minimumDays) : Math.max(1, minimumDays);
  const ceiling = Number.isFinite(maximumDays) ? Math.max(floor, maximumDays) : Number.POSITIVE_INFINITY;
  const rounded = Number.isFinite(algorithmIntervalDays) ? Math.round(algorithmIntervalDays) : floor;
  return Math.min(ceiling, Math.max(floor, rounded));
}

/** 由算法间隔与调整后的实际整数学习日同时生成算法到期日与实际到期日。 */
export function resolveThreeLayerInterval(input: ResolveThreeLayerIntervalInput): ThreeLayerInterval {
  const floor = input.allowZeroDays ? Math.max(0, input.minimumDays ?? 0) : Math.max(1, input.minimumDays ?? 1);
  const ceiling =
    input.maximumDays !== undefined && Number.isFinite(input.maximumDays)
      ? Math.max(floor, input.maximumDays)
      : Number.POSITIVE_INFINITY;
  const algorithmDays = roundAlgorithmDays(input.algorithmIntervalDays, floor, ceiling, Boolean(input.allowZeroDays));
  const actualRaw = Number.isFinite(input.actualDays) ? Math.round(input.actualDays) : algorithmDays;
  const actualDays = Math.min(ceiling, Math.max(floor, actualRaw));
  return {
    separated: true,
    algorithm: {
      algorithmIntervalDays: input.algorithmIntervalDays,
      algorithmDays,
      algorithmDueAt: offsetStudyDayStart(input.baseNow, input.dayStartHour, algorithmDays),
    },
    actual: {
      actualDays,
      actualDueAt: offsetStudyDayStart(input.baseNow, input.dayStartHour, actualDays),
    },
  };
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
  return Math.max(0, studyDayInterval(algorithmDueAt, now, dayStartHour));
}

/** 相对逾期率 = 已逾期学习日数 ÷ 算法间隔整数学习日数；未超过算法到期日为 0。 */
export function relativeOverdueRate(
  now: number,
  interval: { readonly algorithm: Pick<AlgorithmIntervalLayer, 'algorithmDueAt' | 'algorithmDays'> },
  dayStartHour: number,
): number {
  const denominator = interval.algorithm.algorithmDays;
  if (!(denominator > 0)) return 0;
  return algorithmOverdueDays(now, interval, dayStartHour) / denominator;
}

export interface ReviewIntervalStateLike {
  scheduledDays?: unknown;
  finalIntervalDays?: unknown;
  algorithmIntervalDays?: unknown;
  algorithmRoundedDays?: unknown;
  algorithmDueAt?: unknown;
  lastReviewAt?: unknown;
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function timestampMs(value: unknown): number | undefined {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
    const numeric = Number(value);
    if (Number.isFinite(numeric)) return numeric;
  }
  return undefined;
}

function positiveNumber(value: number | undefined): number | undefined {
  return value !== undefined && value > 0 ? value : undefined;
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
  const finalIntervalDays = finiteNumber(state.finalIntervalDays);
  // 旧/迁移状态里的 0、负数或非数值不是有效算法间隔，按缺失处理，避免回退后算法日被夹到 1 造成虚高相对逾期率。
  const explicitAlgorithmInterval = positiveNumber(finiteNumber(state.algorithmIntervalDays));
  const explicitAlgorithmRounded = positiveNumber(finiteNumber(state.algorithmRoundedDays));
  const explicitAlgorithmDue = timestampMs(state.algorithmDueAt);
  const scheduledDays = positiveNumber(finiteNumber(state.scheduledDays));
  const separated =
    explicitAlgorithmDue !== undefined ||
    explicitAlgorithmRounded !== undefined ||
    explicitAlgorithmInterval !== undefined ||
    finalIntervalDays !== undefined;
  if (!separated) return null;
  const lastMs = timestampMs(state.lastReviewAt) ?? lastReviewAtMs;
  const maxDays = Math.max(1, Math.round(Number.isFinite(maximumDays) ? maximumDays : 36500));
  const actualDays =
    finalIntervalDays !== undefined
      ? Math.max(1, Math.round(finalIntervalDays))
      : Number.isFinite(lastMs)
        ? Math.max(1, Math.round(studyDayInterval(lastMs!, actualDueAtMs, dayStartHour)))
        : 1;
  const algorithmIntervalDays =
    explicitAlgorithmInterval ?? scheduledDays ?? positiveNumber(finalIntervalDays) ?? actualDays;
  // 显式算法元数据是排程时算法真实产出的整数学习日（重排关闭均衡时不再按 maximumInterval 截顶），
  // 原样作为相对逾期率的分母，与显式算法到期日同源；只有从旧状态推导时才按 maximumDays 截顶。
  const algorithmDays =
    explicitAlgorithmRounded !== undefined
      ? Math.max(1, Math.round(explicitAlgorithmRounded))
      : roundAlgorithmDays(algorithmIntervalDays, 1, maxDays);
  const algorithmDueAt =
    explicitAlgorithmDue !== undefined
      ? explicitAlgorithmDue
      : Number.isFinite(lastMs)
        ? offsetStudyDayStart(lastMs!, dayStartHour, algorithmDays)
        : actualDueAtMs;
  return {
    separated: true,
    algorithm: { algorithmIntervalDays, algorithmDays, algorithmDueAt },
    actual: { actualDays, actualDueAt: actualDueAtMs },
  };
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
  const intervalMs = Number.isFinite(algorithmIntervalMs) ? Math.max(0, algorithmIntervalMs) : 0;
  const algorithmIntervalDays = intervalMs / STUDY_INTERVAL_DAY_MS;
  if (intervalMs < STUDY_INTERVAL_DAY_MS) {
    const dueAt = now + intervalMs;
    return {
      separated: true,
      algorithm: { algorithmIntervalDays, algorithmDays: 0, algorithmDueAt: dueAt },
      actual: { actualDays: 0, actualDueAt: dueAt },
    };
  }
  const rounded = Math.max(1, Math.round(algorithmIntervalDays));
  const dueAt = offsetStudyDayStart(now, dayStartHour, rounded);
  return {
    separated: true,
    algorithm: { algorithmIntervalDays, algorithmDays: rounded, algorithmDueAt: dueAt },
    actual: { actualDays: rounded, actualDueAt: dueAt },
  };
}
