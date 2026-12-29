/** 与 Anki 原生一致的 FSRS-6 逐步单精度计算内核与调度器包装（优先走共享 Rust 核心 core-rs）。 */
import type { DefaultScheduler } from 'ts-fsrs';
import { getRustCore } from './rust-core';
import { studyDayInterval } from './study-day';

export type Fsrs6MemoryState = { stability: number; difficulty: number };

const q = Math.fround;
const S_MIN = q(0.001);
const S_MAX = 36500;
const D_MIN = 1;
const D_MAX = 10;
const LN_0_9 = q(Math.log(q(0.9)));

function clamp(value: number, low: number, high: number): number {
  return value < low ? low : value > high ? high : value;
}

function quantizeFloat32(value: number, scale: number, low: number, high: number): number {
  if (!Number.isFinite(value) || value <= 0) return value;
  return clamp(q(Math.round(q(q(value) * scale)) / scale), low, high);
}

/** 按交互落盘精度单精度量化稳定度（四位小数），不用于连续历史回放。 */
export function fsrs6QuantizeStability(value: number): number {
  const core = getRustCore();
  if (core) return core.fsrs6QuantizeStability(value);
  return quantizeFloat32(value, 10000, S_MIN, S_MAX);
}

/** 按交互落盘精度单精度量化难度（三位小数），不用于连续历史回放。 */
export function fsrs6QuantizeDifficulty(value: number): number {
  const core = getRustCore();
  if (core) return core.fsrs6QuantizeDifficulty(value);
  return quantizeFloat32(value, 1000, D_MIN, D_MAX);
}

let cachedDecayW20 = NaN;
let cachedDecayVal = 0;
let cachedFactorVal = 0;

export function fsrs6Float32DecayFactor(w20: number): { decay: number; factor: number } {
  const w = q(w20);
  if (w !== cachedDecayW20) {
    cachedDecayW20 = w;
    cachedDecayVal = q(-w);
    cachedFactorVal = q(q(Math.exp(q(LN_0_9 / cachedDecayVal))) - 1);
  }
  return { decay: cachedDecayVal, factor: cachedFactorVal };
}

/** 与 Rust `kn_fsrs6::forgetting_curve` 逐位一致的单精度遗忘曲线，避免统计大循环跨 FFI/JNI 往返。 */
export function fsrs6Float32ForgettingCurve(stability: number, elapsedDays: number, w20: number): number {
  const { decay, factor } = fsrs6Float32DecayFactor(w20);
  const ratio = q(q(elapsedDays) / q(stability));
  return q(Math.pow(q(1 + q(ratio * factor)), decay));
}

export function fsrs6Float32NextInterval(stability: number, desiredRetention: number, w20: number): number {
  const { decay, factor } = fsrs6Float32DecayFactor(w20);
  const term = q(q(Math.pow(q(desiredRetention), q(1 / decay))) - 1);
  return q(q(q(stability) / factor) * term);
}

export function fsrs6Float32Step(
  weights: readonly number[],
  memory: Fsrs6MemoryState | null,
  elapsedDays: number,
  rating: 1 | 2 | 3 | 4,
  enableShortTerm = true,
  retrievability?: number,
): Fsrs6MemoryState {
  const core = getRustCore();
  if (core && weights.length === 21) {
    return core.fsrs6Step(
      Array.from(weights),
      memory,
      elapsedDays,
      rating,
      enableShortTerm,
      typeof retrievability === 'number' && Number.isFinite(retrievability) ? retrievability : null,
    );
  }
  const w = weights.map(q);
  const initDifficulty = (grade: number) => q(q(w[4] - q(Math.exp(q(q(grade - 1) * w[5])))) + 1);
  if (!memory) {
    return {
      stability: clamp(w[rating - 1], S_MIN, S_MAX),
      difficulty: clamp(initDifficulty(rating), D_MIN, D_MAX),
    };
  }
  const s = q(memory.stability);
  const d = q(memory.difficulty);
  const deltaD = q(q(-w[6]) * q(rating - 3));
  let nextD = q(d + q(q(deltaD * q(10 - d)) / 9));
  nextD = clamp(q(nextD + q(w[7] * q(initDifficulty(4) - nextD))), D_MIN, D_MAX);

  let nextS: number;
  if (elapsedDays === 0 && enableShortTerm) {
    const sinc = q(q(Math.pow(s, q(-w[19]))) * q(Math.exp(q(w[17] * q(q(rating - 3) + w[18])))));
    const bounded = rating >= 2 ? Math.max(1, sinc) : sinc;
    nextS = clamp(q(s * bounded), S_MIN, S_MAX);
  } else {
    const r =
      typeof retrievability === 'number' && Number.isFinite(retrievability)
        ? q(retrievability)
        : fsrs6Float32ForgettingCurve(s, elapsedDays, w[20]);
    if (rating === 1) {
      const fail = q(
        q(q(w[11] * q(Math.pow(d, q(-w[12])))) * q(q(Math.pow(q(s + 1), w[13])) - 1)) *
          q(Math.exp(q(q(1 - r) * w[14]))),
      );
      const w17 = enableShortTerm ? w[17] : 0;
      const w18 = enableShortTerm ? w[18] : 0;
      const cap = q(s / q(Math.exp(q(w17 * w18))));
      nextS = clamp(Math.min(fail, cap), S_MIN, S_MAX);
    } else {
      const growth = q(q(q(Math.exp(w[8])) * q(11 - d)) * q(Math.pow(s, q(-w[9]))));
      const response = q(q(Math.exp(q(q(1 - r) * w[10]))) - 1);
      const mult = rating === 2 ? w[15] : rating === 4 ? w[16] : 1;
      const gain = q(q(growth * response) * mult);
      nextS = clamp(q(s * q(1 + gain)), S_MIN, S_MAX);
    }
  }
  return { stability: nextS, difficulty: nextD };
}

type Fsrs6SchedulerLike = Awaited<ReturnType<typeof DefaultScheduler>>;

export function wrapFsrs6Scheduler<T extends Fsrs6SchedulerLike>(
  scheduler: T,
  weights?: readonly number[],
  dayStartHour?: number,
): T {
  const modelConfig = scheduler.model.config;
  const resolved = weights && weights.length === 21 ? weights : modelConfig?.weights;
  if (!Array.isArray(resolved) || resolved.length !== 21) return scheduler;
  const effectiveWeights = resolved.map(q);
  const enableShortTerm =
    modelConfig && 'enableShortTerm' in modelConfig ? modelConfig.enableShortTerm !== false : true;
  const { decay: deckDecay, factor: deckFactor } = fsrs6Float32DecayFactor(effectiveWeights[20]);
  const deckInvDecay = q(1 / deckDecay);

  const forgettingCurve = (memoryState: Fsrs6MemoryState, elapsedDays: number): number => {
    const ratio = q(q(elapsedDays) / q(memoryState.stability));
    return q(Math.pow(q(1 + q(ratio * deckFactor)), deckDecay));
  };

  const nextInterval = (memoryState: Fsrs6MemoryState, desiredRetention: number): number => {
    if (!Number.isFinite(desiredRetention) || desiredRetention <= 0 || desiredRetention > 1) {
      throw RangeError('Desired retention rate should be in the range (0,1]');
    }
    const term = q(q(Math.pow(q(desiredRetention), deckInvDecay)) - 1);
    return Math.max(Math.round(q(q(q(memoryState.stability) / deckFactor) * term)), 1);
  };

  const step = (input: {
    memoryState?: Fsrs6MemoryState | null;
    elapsedDays: number;
    retrievability?: number;
    rating: number;
  }): Fsrs6MemoryState => {
    const { memoryState, elapsedDays, retrievability, rating } = input;
    const s = memoryState?.stability ?? 0;
    const d = memoryState?.difficulty ?? 0;
    if (elapsedDays < 0) throw RangeError(`Invalid delta_t "${elapsedDays}"`);
    if (rating < 0 || rating > 4) throw RangeError(`Invalid grade "${rating}"`);
    if (rating === 0) return { stability: s, difficulty: d };
    if (s === 0 && d === 0) {
      return fsrs6Float32Step(effectiveWeights, null, elapsedDays, rating as 1 | 2 | 3 | 4, enableShortTerm);
    }
    if (d < D_MIN || s < S_MIN) {
      throw RangeError(`Invalid memory state { difficulty: ${d}, stability: ${s} }`);
    }
    return fsrs6Float32Step(
      effectiveWeights,
      { stability: s, difficulty: d },
      elapsedDays,
      rating as 1 | 2 | 3 | 4,
      enableShortTerm,
      retrievability,
    );
  };

  const forward = (input: {
    history: ReadonlyArray<{ rating: number; deltaT: number }>;
    initialState?: Fsrs6MemoryState | null;
  }): Fsrs6MemoryState[] => {
    const states: Fsrs6MemoryState[] = [];
    let current = input.initialState ?? null;
    for (const review of input.history) {
      current = step({ memoryState: current, rating: review.rating, elapsedDays: review.deltaT });
      states.push(current);
    }
    return states;
  };

  Object.assign(scheduler.model, { step, nextInterval, forgettingCurve, forward });
  if (typeof dayStartHour === 'number' && Number.isInteger(dayStartHour) && dayStartHour >= 0 && dayStartHour <= 23) {
    Object.assign(scheduler.chrono, {
      difference: (from: Date, to: Date) => Math.max(0, studyDayInterval(from.getTime(), to.getTime(), dayStartHour)),
    });
  }
  return scheduler;
}
