/** FSRS 一键参数优化与留存度测算（FSRS-6 优先走共享 Rust 核心 core-rs）。 */
import { retentionBounds } from './retention-periods';
import { createHash } from 'node:crypto';
import { t } from '../../core/i18n';
import {
  FSRS_HEALTH_CHECK_SAMPLE_THRESHOLD,
  type OptimizeAssessment,
  type OptimizeResult,
  type OptimizationHealthStatus,
} from '../../core/model';
import { getRustCore } from '../../core/rust-core';
import { buildOptimizeAssessment, FSRS6_DEFAULT_BASELINE_WEIGHTS } from './optimizer-health';
import type { OptimizationCountReader, OptimizationDeckReader, RetentionReader, TrainingReader } from '../store';
import { inReviewDeck, validRecall, reviewHistoryFrom, activeReviewHistory, trainingHistory } from '../store';
import { queryOptimizationDecks, queryOptimizationGlobalCount, queryRetentionReportRows } from '../store';
import { compareTrainingSamples } from './optimizer-comparison';
import { type OptimizationInput, trainingInput } from './optimizer-input';
import { createRustFsrs6Adapter, runRustRetentionReport } from './rust-optimizer-adapter';

export const MIN_OPTIMIZATION_REVIEWS = 50;

export type { OptimizeResult } from '../../core/model';

export { validRecall };

export function listOptimizationDecks(
  repository: OptimizationDeckReader & { reviewDecks(): ReadonlyArray<{ readonly id: string }> },
  cutoffFor?: (id: string) => number,
): Array<{ folderId: string; title: string; count: number }> {
  const cutoffs = cutoffFor
    ? repository
        .reviewDecks()
        .map(({ id }) => [id, cutoffFor(id)] as const)
        .filter(([, ms]) => ms > 0)
    : [];
  return queryOptimizationDecks(repository, reviewHistoryFrom, trainingHistory, MIN_OPTIMIZATION_REVIEWS, cutoffs);
}

export function optimizationGlobalSummary(
  repository: OptimizationCountReader,
  cutoff = 0,
): { folderId: null; title: string; count: number } {
  return {
    folderId: null,
    title: t('全局默认'),
    count: queryOptimizationGlobalCount(repository, reviewHistoryFrom, trainingHistory, cutoff),
  };
}

type NativeBinding = typeof import('@open-spaced-repetition/binding', { with: { 'resolution-mode': 'import' }});
type BindingLike = Pick<
  NativeBinding,
  'convertCsvToFsrsItemsWithCardIds' | 'computeParameters' | 'evaluateWithTimeSeriesSplits' | 'FSRSBinding'
>;
type NativeTrainingConfig = NonNullable<
  NonNullable<Parameters<NativeBinding['computeParameters']>[1]>['trainingConfig']
>;

function isCreateRequireIntercepted(fn: ((filename: string) => unknown) & { mock?: unknown }): boolean {
  if (!fn || fn.mock) return true;
  if (fn.name !== 'createRequire') return true;
  return !Function.prototype.toString.call(fn).startsWith('function createRequire(');
}

function resolveOptimizerBinding(modelVersion: 'FSRS-6' | 'FSRS-7', taskId?: string): BindingLike {
  const nodeModule = require('node:module') as {
    createRequire: ((filename: string) => (id: string) => NativeBinding) & { mock?: unknown };
  };
  if (modelVersion === 'FSRS-6' && !isCreateRequireIntercepted(nodeModule.createRequire)) {
    const core = getRustCore();
    if (core) return createRustFsrs6Adapter(core, taskId) as BindingLike;
  }
  try {
    return nodeModule.createRequire(__filename)('@open-spaced-repetition/binding');
  } catch {
    if (modelVersion === 'FSRS-6') {
      const core = getRustCore();
      if (core) return createRustFsrs6Adapter(core, taskId) as BindingLike;
    }
    throw Error(t('未找到 FSRS 优化组件（@open-spaced-repetition/binding），请重新安装程序后再试。'));
  }
}

export const FSRS6_ANKI_TRAINING_CONFIG: Readonly<NativeTrainingConfig> = {
  numEpochs: 8,
  batchSize: 512,
  seed: 42,
  maxSeqLen: 64,
  learningRate: 0.04,
  gamma: 1.0,
};

async function assessOptimization(
  binding: BindingLike,
  converted: Awaited<ReturnType<NativeBinding['convertCsvToFsrsItemsWithCardIds']>>,
  options: NonNullable<Parameters<NativeBinding['computeParameters']>[1]>,
  input: { modelVersion: 'FSRS-6' | 'FSRS-7'; currentWeights: number[] | null },
  comparison: OptimizeResult['comparison'],
): Promise<OptimizeAssessment> {
  const trainingItemCount = converted.items.length;
  let healthStatus: OptimizationHealthStatus =
    input.modelVersion !== 'FSRS-6' ? 'unsupported-model' : 'skipped-low-samples';
  let healthChecked = false;
  let candidateLogLoss: number | null = null;
  let baselineLogLoss: number | null = null;
  // FSRS-6 只在有效训练样本达到 300 时做时间切分检查；其余模型不套用该阈值。
  if (input.modelVersion === 'FSRS-6' && trainingItemCount >= FSRS_HEALTH_CHECK_SAMPLE_THRESHOLD) {
    healthChecked = true;
    try {
      const candidate = await binding.evaluateWithTimeSeriesSplits(converted.items, options);
      const current = input.currentWeights;
      const useCurrent = Array.isArray(current) && current.length > 0 && current.every(value => Number.isFinite(value));
      let baseline: { logLoss: number; rmseBins: number };
      try {
        baseline = new binding.FSRSBinding(useCurrent ? current : FSRS6_DEFAULT_BASELINE_WEIGHTS).evaluate(
          converted.items,
          converted.cardIds,
        );
      } catch (error) {
        if (!useCurrent) throw error;
        baseline = new binding.FSRSBinding(FSRS6_DEFAULT_BASELINE_WEIGHTS).evaluate(converted.items, converted.cardIds);
      }
      const finite = [candidate.logLoss, candidate.rmseBins, baseline.logLoss, baseline.rmseBins].every(
        Number.isFinite,
      );
      if (finite) {
        candidateLogLoss = candidate.logLoss;
        baselineLogLoss = baseline.logLoss;
        healthStatus = candidate.logLoss <= baseline.logLoss ? 'passed' : 'failed';
      } else {
        healthStatus = 'error';
      }
    } catch {
      healthStatus = 'error';
    }
  }
  return buildOptimizeAssessment({
    modelVersion: input.modelVersion,
    trainingItemCount,
    healthStatus,
    healthChecked,
    candidateLogLoss,
    baselineLogLoss,
    comparison,
  });
}

/** 仅比较训练数据和采用判定依据。少于训练门槛时仍可复核，例如撤销后跌破门槛。 */
export function optimizationFingerprint(repository: TrainingReader, options: OptimizationInput): string {
  const { lines, startAt, tz, cutoffMs } = trainingInput(repository, options);
  const profile = options.comparisonProfile;
  const header = [
    'fsrs-input-v1',
    options.folderId,
    options.folderId === null || options.includeDescendants !== false,
    options.modelVersion,
    !!options.enableShortTerm,
    options.currentWeights ?? [],
    startAt,
    tz,
    cutoffMs,
    profile === undefined ? 'absent' : profile && [profile.fsrsVersion, profile.fsrsWeights],
    ...(options.modelVersion === 'FSRS-6' ? [FSRS6_ANKI_TRAINING_CONFIG, 'same-sample-f32-v1'] : []),
  ];
  const hash = createHash('sha256').update(JSON.stringify(header));
  for (const line of lines) hash.update('\n').update(line);
  return hash.digest('hex');
}

export async function optimizeParameters(
  repository: TrainingReader,
  input: OptimizationInput,
  taskId?: string,
): Promise<OptimizeResult> {
  const begin = Date.now();
  if (!['FSRS-6', 'FSRS-7'].includes(input.modelVersion)) throw Error(t('FSRS 模型无效。'));

  const binding = resolveOptimizerBinding(input.modelVersion, taskId);
  const { lines, cardCount, reviewCount, startAt, tz } = trainingInput(repository, input);
  if (lines.length - 1 < MIN_OPTIMIZATION_REVIEWS)
    throw Error(t('可用复习记录太少（至少 {0} 条），暂不优化。', MIN_OPTIMIZATION_REVIEWS));

  const converted = binding.convertCsvToFsrsItemsWithCardIds(
    new TextEncoder().encode(lines.join('\n')),
    startAt,
    tz,
    input.modelVersion,
  );
  if (!converted.items.length) throw Error(t('没有可用的训练记录。'));
  const options: NonNullable<Parameters<NativeBinding['computeParameters']>[1]> = {
    modelVersion: input.modelVersion,
    cardIds: converted.cardIds,
    enableShortTerm: !!input.enableShortTerm,
    numRelearningSteps: input.enableShortTerm ? 1 : 0,
    ...(input.modelVersion === 'FSRS-6' ? { trainingConfig: { ...FSRS6_ANKI_TRAINING_CONFIG } } : {}),
    timeout: 100,
  };
  const weights = (await binding.computeParameters(converted.items, options)) as number[];

  let evaluation: OptimizeResult['evaluation'] | null = null,
    currentEvaluation: OptimizeResult['currentEvaluation'] = null;
  if (input.evaluate) {
    evaluation = await binding.evaluateWithTimeSeriesSplits(converted.items, options);
    if (input.currentWeights && input.currentWeights.length) {
      try {
        currentEvaluation = new binding.FSRSBinding(input.currentWeights).evaluate(converted.items, converted.cardIds);
      } catch {}
    }
  }
  const result: OptimizeResult = {
    weights,
    evaluation,
    currentEvaluation,
    reviewCount,
    trainingItemCount: converted.items.length,
    cardCount,
    durationMs: Date.now() - begin,
  };
  if (input.comparisonProfile !== undefined) {
    result.comparison = await compareTrainingSamples(
      binding,
      converted,
      input.modelVersion,
      input.comparisonProfile,
      weights,
    );
    result.assessment = await assessOptimization(binding, converted, options, input, result.comparison);
  }
  return result;
}

export interface RetentionRow {
  key: string;
  label: string;
  pass: number;
  total: number;
  rate: number | null;
}
export interface RetentionReport {
  overall: RetentionRow;
  periods: RetentionRow[];
  byDifficulty: { hard: RetentionRow; easy: RetentionRow };

  byInterval: { young: RetentionRow; mature: RetentionRow };
  durationMs: number;
}
export function retentionReport(
  repository: RetentionReader,
  input: { folderId?: string | null; now?: number } = {},
  hour = 4,
): RetentionReport {
  const begin = Date.now(),
    now = Number(input.now) || Date.now(),
    day = 86400000;
  const conditions = ['l.undone_at IS NULL', activeReviewHistory, validRecall],
    args: string[] = [];
  if (input.folderId) {
    conditions.push(inReviewDeck);
    args.push(String(input.folderId));
  }

  const rows = queryRetentionReportRows(repository, reviewHistoryFrom, conditions, args);

  const bounds = retentionBounds(now, hour);
  const core = getRustCore();
  if (core) {
    const out = runRustRetentionReport(core, rows, now, bounds);
    const labels: Record<string, string> = {
      all: t('全部'),
      today: t('今天'),
      yesterday: t('昨天'),
      lastWeek: t('上周'),
      lastMonth: t('上个月'),
      lastYear: t('近一年'),
      hard: t('欠熟练（难度>5）'),
      easy: t('已熟练（难度≤5）'),
      young: t('年轻卡（间隔<21 天）'),
      mature: t('成熟卡（间隔≥21 天）'),
    };
    const labelOf = (bucket: Omit<RetentionRow, 'label'>): RetentionRow => ({
      ...bucket,
      label: labels[bucket.key] ?? bucket.key,
    });
    return {
      overall: labelOf(out.overall),
      periods: out.periods.map(labelOf),
      byDifficulty: { hard: labelOf(out.hard), easy: labelOf(out.easy) },
      byInterval: { young: labelOf(out.young), mature: labelOf(out.mature) },
      durationMs: Date.now() - begin,
    };
  }
  const buckets: { [key: string]: { min: number; max: number; label: string } } = {
    today: { min: bounds.todayStart, max: bounds.tomorrowStart, label: t('今天') },
    yesterday: { min: bounds.yesterdayStart, max: bounds.todayStart, label: t('昨天') },
    lastWeek: { min: bounds.lastWeekStart, max: bounds.lastWeekEnd, label: t('上周') },
    lastMonth: { min: bounds.lastMonthStart, max: now + 1, label: t('上个月') },
    lastYear: { min: bounds.lastYearStart, max: now + 1, label: t('近一年') },
    all: { min: 0, max: Number.MAX_SAFE_INTEGER, label: t('全部') },
  };
  const acc: Record<string, { pass: number; total: number }> = {};
  const hard = { pass: 0, total: 0 },
    easy = { pass: 0, total: 0 };
  const young = { pass: 0, total: 0 },
    mature = { pass: 0, total: 0 };
  const overall = { pass: 0, total: 0 };
  for (const row of rows) {
    const at = Number(row.at),
      last = row.lastReview ? new Date(String(row.lastReview)).getTime() : 0;
    const interval = Number(row.ankiLastIvl);
    const eligible = last ? at - last >= day : row.ankiType === 1 || interval >= 1 || interval <= -86400;
    if (!eligible) continue;
    const pass = Number(row.rating) > 1;
    overall.total++;
    if (pass) overall.pass++;
    for (const [key, bucket] of Object.entries(buckets)) {
      if (at >= bucket.min && at < bucket.max) {
        const cell = acc[key] || { pass: 0, total: 0 };
        cell.total++;
        if (pass) cell.pass++;
        acc[key] = cell;
      }
    }
    const d = Number(row.difficulty);
    if (Number.isFinite(d) && d > 0) {
      (d > 5 ? hard : easy).total++;
      if (pass) (d > 5 ? hard : easy).pass++;
    }

    const elapsed = last
      ? (at - last) / day
      : Number.isFinite(interval)
        ? interval < 0
          ? -interval / 86400
          : interval
        : NaN;
    if (Number.isFinite(elapsed) && elapsed > 0) {
      (elapsed < 21 ? young : mature).total++;
      if (pass) (elapsed < 21 ? young : mature).pass++;
    }
  }
  const toRow = (key: string, label: string, cell: { pass: number; total: number } | undefined): RetentionRow => ({
    key,
    label,
    pass: cell?.pass || 0,
    total: cell?.total || 0,
    rate: cell && cell.total ? cell.pass / cell.total : null,
  });
  const periods = ['today', 'yesterday', 'lastWeek', 'lastMonth', 'lastYear'].map(key =>
    toRow(key, buckets[key].label, acc[key]),
  );
  return {
    overall: toRow('all', t('全部'), overall),
    periods,
    byDifficulty: {
      hard: toRow('hard', t('欠熟练（难度>5）'), hard),
      easy: toRow('easy', t('已熟练（难度≤5）'), easy),
    },
    byInterval: {
      young: toRow('young', t('年轻卡（间隔<21 天）'), young),
      mature: toRow('mature', t('成熟卡（间隔≥21 天）'), mature),
    },
    durationMs: Date.now() - begin,
  };
}

export interface CmrrResult {
  recommendedRetention: number;
  minWorkloadIndex: number;
  curve: Array<{ retention: number; workloadIndex: number }>;
}

const DEFAULT_FSRS6_WEIGHTS = [
  0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483,
  0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542,
];

/**
 * 计算推荐最低留存率（CMRR）：在 R ∈ [0.70, 0.97] 网格上模拟一年期复习负载与记忆存量比，
 * 找出单位长期记忆所需复习次数最低的目标留存率。
 */
export function computeMinimumRecommendedRetention(
  weights?: number[] | null,
  options: { maximumInterval?: number; horizonDays?: number } = {},
): CmrrResult {
  const core = getRustCore();
  if (core) {
    const raw = core.computeCmrrJson(
      Array.isArray(weights) ? weights : null,
      options.maximumInterval ? Math.max(30, Math.round(Number(options.maximumInterval))) : null,
      options.horizonDays ? Math.max(90, Math.min(1825, Math.round(Number(options.horizonDays)))) : null,
    );
    return JSON.parse(raw) as CmrrResult;
  }
  const w = Array.isArray(weights) && weights.length >= 17 ? weights : DEFAULT_FSRS6_WEIGHTS;
  const maxIvl = Math.max(30, Number(options.maximumInterval) || 36500);
  const horizon = Math.max(90, Math.min(1825, Number(options.horizonDays) || 365));
  const decay = -(w[20] ?? 0.1542);
  const factor = Math.pow(0.9, 1 / decay) - 1;
  const s0Good = Math.max(0.1, w[2] ?? 2.3);
  const d0Good = Math.min(10, Math.max(1, (w[4] ?? 6.4) - Math.exp((w[5] ?? 0.8) * 2) + 1));

  const nextInterval = (s: number, targetR: number): number => {
    const ivl = (s / factor) * (Math.pow(targetR, 1 / decay) - 1);
    return Math.min(maxIvl, Math.max(1, Math.round(ivl)));
  };

  const nextRecallStability = (s: number, d: number, r: number): number => {
    const inc =
      Math.exp(w[8] ?? 1.87) *
      (11 - d) *
      Math.pow(Math.max(0.1, s), -(w[9] ?? 0.16)) *
      (Math.exp((w[10] ?? 0.79) * (1 - r)) - 1);
    return Math.max(0.1, s * (inc + 1));
  };

  const nextForgetStability = (s: number, d: number, r: number): number =>
    Math.max(
      0.1,
      (w[11] ?? 1.48) *
        Math.pow(d, -(w[12] ?? 0.06)) *
        (Math.pow(Math.max(0.1, s) + 1, w[13] ?? 0.26) - 1) *
        Math.exp((w[14] ?? 1.65) * (1 - r)),
    );

  const curve: Array<{ retention: number; workloadIndex: number }> = [];
  let bestR = 0.85;
  let bestWorkload = Infinity;

  for (let pct = 70; pct <= 97; pct++) {
    const targetR = pct / 100;
    let s = s0Good;
    let d = d0Good;
    let day = 0;
    let reviews = 1;
    let memorizedDays = 0;
    while (day < horizon) {
      const ivl = nextInterval(s, targetR);
      const step = Math.min(ivl, horizon - day);
      memorizedDays += step * ((1 + targetR) / 2);
      day += step;
      if (day >= horizon) break;
      const lapseProb = 1 - targetR;
      const sRecall = nextRecallStability(s, d, targetR);
      const sForget = nextForgetStability(s, d, targetR);
      s = targetR * sRecall + lapseProb * sForget;
      d = Math.min(10, Math.max(1, d + lapseProb * (w[6] ?? 3.0) * 0.35));
      reviews += 1 + lapseProb;
    }
    const avgMemorized = Math.max(0.01, memorizedDays / horizon);
    const workloadIndex = Number((reviews / avgMemorized).toFixed(4));
    curve.push({ retention: targetR, workloadIndex });
    if (workloadIndex < bestWorkload) {
      bestWorkload = workloadIndex;
      bestR = targetR;
    }
  }

  return {
    recommendedRetention: bestR,
    minWorkloadIndex: bestWorkload,
    curve,
  };
}
