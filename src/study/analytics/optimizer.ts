/** FSRS 一键参数优化与留存度测算（延迟加载原生 binding）。 */
import { createHash } from 'node:crypto';
import { studyHistoryCutoff } from '../../core/study-day';
import { t } from '../../core/i18n';
import {
  FSRS_HEALTH_CHECK_SAMPLE_THRESHOLD,
  type OptimizeAssessment,
  type OptimizeResult,
  type OptimizationHealthStatus,
} from '../../core/model';
import { buildOptimizeAssessment, FSRS6_DEFAULT_BASELINE_WEIGHTS } from './optimizer-health';
import type { ReviewSettings } from '../../core/settings';
import type { OptimizationCountReader, OptimizationDeckReader, RetentionReader, TrainingReader } from '../store';
import { inReviewDeck, validRecall, reviewHistoryFrom, activeReviewHistory, trainingHistory } from '../store';
import { queryOptimizationDecks, queryOptimizationGlobalCount, queryOptimizationRows, queryRetentionReportRows } from '../store';
import { compareTrainingSamples } from './optimizer-comparison';

export const MIN_OPTIMIZATION_REVIEWS = 50;

export type { OptimizeResult } from '../../core/model';

export { validRecall };

export function listOptimizationDecks(
  repository: OptimizationDeckReader & { reviewDecks(): ReadonlyArray<{ readonly id: string }> },
  cutoffFor?: (id: string) => number,
): Array<{ folderId: string; title: string; count: number }> {
  const cutoffs = cutoffFor
    ? repository.reviewDecks().map(({ id }) => [id, cutoffFor(id)] as const).filter(([, ms]) => ms > 0)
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

type NativeBinding = typeof import('@open-spaced-repetition/binding', { with: { 'resolution-mode': 'import' } });

async function assessOptimization(
  binding: NativeBinding,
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
  // FSRS-6 只在有效训练样本超过 300 时做时间切分检查；其余模型不套用该阈值。
  if (input.modelVersion === 'FSRS-6' && trainingItemCount > FSRS_HEALTH_CHECK_SAMPLE_THRESHOLD) {
    healthChecked = true;
    try {
      const candidate = await binding.evaluateWithTimeSeriesSplits(converted.items, options);
      const current = input.currentWeights;
      const useCurrent =
        Array.isArray(current) && current.length > 0 && current.every(value => Number.isFinite(value));
      let baseline: { logLoss: number; rmseBins: number };
      try {
        baseline = new binding.FSRSBinding(useCurrent ? current : FSRS6_DEFAULT_BASELINE_WEIGHTS).evaluate(
          converted.items,
          converted.cardIds,
        );
      } catch (error) {
        if (!useCurrent) throw error;
        baseline = new binding.FSRSBinding(FSRS6_DEFAULT_BASELINE_WEIGHTS).evaluate(
          converted.items,
          converted.cardIds,
        );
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

/** 训练与断点复核共享筛选、排序、临时编号和输入值归一化，复核无需加载训练组件。 */
function trainingInput(repository: TrainingReader, input: Parameters<typeof optimizeParameters>[1]) {
  const tz = input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    startAt = input.nextDayStartsAt ?? 4;

  const limit = input.maxRows === undefined ? -1 : Math.max(8, Math.floor(Number(input.maxRows) || 8));

  const conditions = [trainingHistory],
    args: (string | number)[] = [];
  if (input.folderId) {
    conditions.push(input.includeDescendants === false ? 'r.review_deck_id=?' : inReviewDeck);
    args.push(String(input.folderId));
  }
  const cutoffMs = studyHistoryCutoff(input.ignoreRevlogsBefore, startAt, input.timezone);
  if (cutoffMs > 0) {
    conditions.push('l.reviewed_at>=?');
    args.push(cutoffMs);
  }
  const rows = queryOptimizationRows(repository, reviewHistoryFrom, conditions, args, limit);

  const stateOf = (row: { before_state: string }, type: unknown): number => {
    if (type === 0) return 1;
    if (type === 1 || type === 3) return 2;
    if (type === 2) return 3;
    try {
      const state = JSON.parse(String(row.before_state || 'null'))?.state;
      if (typeof state === 'number' && state >= 0 && state <= 3) return state;
      if (typeof state === 'string') {
        const at = ['New', 'Learning', 'Review', 'Relearning'].indexOf(state);
        if (at >= 0) return at;
      }
    } catch {}
    return 2;
  };
  const lines = ['card_id,review_time,review_rating,review_state,review_duration'];
  // SQL 仍从新到旧取相同一批事件；以各卡最早的有效事件确定临时编号。
  const cards = new Map<string, { id: number; firstRow: number }>();
  for (const row of rows) {
    const id = String(row.node_id),
      rating = Number(row.rating),
      time = Number(row.reviewed_at);
    let details: { anki?: { type?: unknown; time?: unknown }; durationMs?: unknown } | undefined;
    try {
      details = JSON.parse(String(row.details || '{}'));
    } catch {}
    const ankiTime = details?.anki?.time;
    const duration = typeof ankiTime === 'number' && ankiTime > 0 ? ankiTime : details?.durationMs;
    const durationMs = typeof duration === 'number' && duration > 0 && duration <= 2147483647 ? Math.round(duration) : 0;
    let card = cards.get(id);
    if (!card) {
      card = { id: cards.size + 1, firstRow: lines.length };
      cards.set(id, card);
    }
    card.firstRow = lines.length;
    lines.push(`${card.id},${time},${rating},${stateOf(row, details?.anki?.type)},${durationMs}`);
  }
  // 原始 ID 不进 CSV。按事件次序编号，也不会因某张旧卡刚复习过就把所有组改号。
  const csvId: string[] = [];
  const firstReviewed = Array.from(cards.values()).sort((a, b) => b.firstRow - a.firstRow);
  for (const [index, card] of firstReviewed.entries()) csvId[card.id] = String(index + 1).padStart(16, '0');
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i],
      comma = line.indexOf(',');
    lines[i] = csvId[Number(line.slice(0, comma))] + line.slice(comma);
  }

  return { lines, cardCount: cards.size, startAt, tz, cutoffMs };
}

/** 仅比较训练数据和采用判定依据。少于训练门槛时仍可复核，例如撤销后跌破门槛。 */
export function optimizationFingerprint(
  repository: TrainingReader,
  options: Parameters<typeof optimizeParameters>[1],
): string {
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
  ];
  const hash = createHash('sha256').update(JSON.stringify(header));
  for (const line of lines) hash.update('\n').update(line);
  return hash.digest('hex');
}

export async function optimizeParameters(
  repository: TrainingReader,
  input: {
    folderId: string | null;
    includeDescendants?: boolean;
    modelVersion: 'FSRS-6' | 'FSRS-7';
    enableShortTerm: boolean;
    currentWeights: number[] | null;
    evaluate?: boolean;
    comparisonProfile?: ReviewSettings | null;
    timezone?: string | number;
    nextDayStartsAt?: number;
    maxRows?: number;
    ignoreRevlogsBefore?: string | number | null;
  },
): Promise<OptimizeResult> {
  const begin = Date.now();
  if (!['FSRS-6', 'FSRS-7'].includes(input.modelVersion)) throw Error(t('FSRS 模型无效。'));

  let binding: NativeBinding;
  try {
    binding = require('node:module').createRequire(__filename)('@open-spaced-repetition/binding');
  } catch {
    throw Error(t('未找到 FSRS 优化组件（@open-spaced-repetition/binding），请重新安装程序后再试。'));
  }
  const { lines, cardCount, startAt, tz } = trainingInput(repository, input);
  if (lines.length - 1 < MIN_OPTIMIZATION_REVIEWS)
    throw Error(t('可用复习记录太少（至少 {0} 条），暂不优化。', MIN_OPTIMIZATION_REVIEWS));

  const converted = binding.convertCsvToFsrsItemsWithCardIds(
    new TextEncoder().encode(lines.join('\n')),
    startAt,
    tz,
    input.modelVersion,
  );
  if (!converted.items.length) throw Error(t('没有可用的训练记录。'));
  const options = {
    modelVersion: input.modelVersion,
    cardIds: converted.cardIds,
    enableShortTerm: !!input.enableShortTerm,

    numRelearningSteps: input.enableShortTerm ? 1 : 0,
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
    reviewCount: lines.length - 1,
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

  const startOfDay = (daysAgo: number) => {
    const date = new Date(now);
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - daysAgo);
    return date.getTime();
  };
  const todayStart = startOfDay(0);
  const buckets: { [key: string]: { min: number; max: number; label: string } } = {
    today: { min: todayStart, max: startOfDay(-1), label: t('今天') },
    yesterday: { min: startOfDay(1), max: todayStart, label: t('昨天') },
    lastWeek: { min: startOfDay(14), max: startOfDay(7), label: t('上周') },
    lastMonth: { min: now - 30 * day, max: now, label: t('上个月') },
    lastYear: { min: now - 365 * day, max: now, label: t('近一年') },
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
