/** 将共享 Rust 核心（core-rs）的 FSRS-6 优化与评估接口适配为桌面优化器契约。 */
import type { RustCoreNative } from '../../core/rust-core';

export interface Fsrs6ReviewItemLike {
  readonly reviews: ReadonlyArray<{ readonly rating: number; readonly deltaT: number }>;
}

export interface Fsrs6ItemsWithCardIdsLike {
  readonly items: Fsrs6ReviewItemLike[];
  readonly cardIds: number[];
}

export interface Fsrs6EvalScore {
  logLoss: number;
  rmseBins: number;
}

export interface Fsrs6ComputeOptionsLike {
  modelVersion?: 'FSRS-6' | 'FSRS-7';
  cardIds?: number[];
  enableShortTerm: boolean;
  numRelearningSteps?: number;
  trainingConfig?: {
    numEpochs: number;
    batchSize: number;
    seed: number;
    maxSeqLen: number;
    learningRate: number;
    gamma: number;
  };
  timeout?: number;
}

export interface Fsrs6BindingAdapter {
  convertCsvToFsrsItemsWithCardIds(
    bytes: Uint8Array,
    startAt: number,
    tz: string | number,
    modelVersion?: 'FSRS-6' | 'FSRS-7',
  ): Fsrs6ItemsWithCardIdsLike;
  computeParameters(items: ReadonlyArray<Fsrs6ReviewItemLike>, options?: Fsrs6ComputeOptionsLike): Promise<number[]>;
  evaluateWithTimeSeriesSplits(
    items: ReadonlyArray<Fsrs6ReviewItemLike>,
    options?: Fsrs6ComputeOptionsLike,
  ): Promise<Fsrs6EvalScore>;
  FSRSBinding: new (
    weights: number[],
  ) => {
    evaluate(items: ReadonlyArray<Fsrs6ReviewItemLike>, cardIds?: number[]): Fsrs6EvalScore;
  };
}

function serializeItems(items: ReadonlyArray<Fsrs6ReviewItemLike>) {
  return items.map(item => ({
    reviews: item.reviews.map(r => ({ rating: r.rating, deltaT: r.deltaT })),
  }));
}

function buildConfig(options?: Fsrs6ComputeOptionsLike) {
  const tc = options?.trainingConfig;
  return {
    enableShortTerm: options?.enableShortTerm ?? true,
    numRelearningSteps: options?.numRelearningSteps ?? (options?.enableShortTerm === false ? 0 : 1),
    numEpochs: tc?.numEpochs ?? 8,
    batchSize: tc?.batchSize ?? 512,
    seed: tc?.seed ?? 42,
    maxSeqLen: tc?.maxSeqLen ?? 64,
    learningRate: tc?.learningRate ?? 0.04,
    gamma: tc?.gamma ?? 1.0,
  };
}

export function createRustFsrs6Adapter(core: RustCoreNative, taskId?: string): Fsrs6BindingAdapter {
  class RustFsrs6Evaluator {
    constructor(private readonly weights: number[]) {}
    evaluate(items: ReadonlyArray<Fsrs6ReviewItemLike>, cardIds?: number[]): Fsrs6EvalScore {
      const raw = core.fsrs6EvaluateJson(
        JSON.stringify({
          weights: this.weights,
          items: serializeItems(items),
          cardIds: cardIds ?? null,
        }),
      );
      return JSON.parse(raw) as Fsrs6EvalScore;
    }
  }

  return {
    convertCsvToFsrsItemsWithCardIds(bytes, startAt, tz, modelVersion) {
      if (modelVersion && modelVersion !== 'FSRS-6') {
        throw Error(`Rust 核心仅支持 FSRS-6，收到 ${modelVersion}`);
      }
      const csv = new TextDecoder().decode(bytes);
      const raw = core.fsrs6ConvertCsvJson(
        JSON.stringify({
          csv,
          nextDayStartsAt: startAt,
          timezoneOrOffset: tz,
        }),
      );
      return JSON.parse(raw) as Fsrs6ItemsWithCardIdsLike;
    },
    async computeParameters(items, options) {
      const raw = core.fsrs6ComputeParametersJson(
        JSON.stringify({
          items: serializeItems(items),
          cardIds: options?.cardIds ?? null,
          config: buildConfig(options),
          taskId,
        }),
      );
      return JSON.parse(raw) as number[];
    },
    async evaluateWithTimeSeriesSplits(items, options) {
      const raw = core.fsrs6EvaluateSplitsJson(
        JSON.stringify({
          items: serializeItems(items),
          cardIds: options?.cardIds ?? null,
          config: buildConfig(options),
          taskId,
        }),
      );
      return JSON.parse(raw) as Fsrs6EvalScore;
    },
    FSRSBinding: RustFsrs6Evaluator,
  };
}

export interface RetentionInputLike {
  at: number | string;
  rating: number | string;
  lastReview?: unknown;
  ankiLastIvl?: unknown;
  ankiType?: unknown;
  difficulty?: unknown;
}

export interface RetentionBucketLike {
  key: string;
  pass: number;
  total: number;
  rate: number | null;
}

export interface RustRetentionOutput {
  overall: RetentionBucketLike;
  periods: RetentionBucketLike[];
  hard: RetentionBucketLike;
  easy: RetentionBucketLike;
  young: RetentionBucketLike;
  mature: RetentionBucketLike;
}

import { applyCalendarPeriods, type retentionBounds } from './retention-periods';
export function runRustRetentionReport(
  core: RustCoreNative,
  rows: ReadonlyArray<RetentionInputLike>,
  now: number,
  bounds: ReturnType<typeof retentionBounds>,
): RustRetentionOutput {
  const rustRows = rows.map(row => {
    const lastMs = row.lastReview ? new Date(String(row.lastReview)).getTime() : null;
    const ivl = Number(row.ankiLastIvl);
    const diff = Number(row.difficulty);
    const ankiType = row.ankiType === null || row.ankiType === undefined ? null : Number(row.ankiType);
    return {
      at: Number(row.at),
      rating: Number(row.rating),
      lastReviewMs: lastMs !== null && Number.isFinite(lastMs) ? lastMs : null,
      ankiLastIvl: Number.isFinite(ivl) ? ivl : null,
      ankiType: ankiType !== null && Number.isFinite(ankiType) ? ankiType : null,
      difficulty: Number.isFinite(diff) ? diff : null,
    };
  });
  const output = JSON.parse(
    core.fsrs6RetentionReportJson(JSON.stringify({ rows: rustRows, nowMs: now, bounds })),
  ) as RustRetentionOutput;
  applyCalendarPeriods(output.periods, rustRows, now, bounds);
  return output;
}
