import { t } from '../core/i18n';
// FSRS 一键优化与留存度测算。
// 使用官方原生组件 @open-spaced-repetition/binding（napi-rs 绑定，支持 FSRS-6/7）。
// 数据来源：统一 review_log（Anki 导入的历史也已按卡片写入这里），只读，不修改任何排程。
// 为什么用 createRequire 延迟加载而不是静态 import：
//   1) 原生 .node 不能被 esbuild 打包，静态 import 会让 worker 启动时就 require 组件，
//      组件缺失会拖垮整个 worker（数据库线程直接 fatal）；
//   2) 延迟加载把"缺组件"变成一条可读错误，只影响优化这一个动作。
// 打包：scripts/native-dependencies.mjs 会把该包（含 win32-x64-msvc 等平台包）复制进 resources/app。
import type { Repository } from '../data/database';
import { inReviewDeck } from './queue';

export const MIN_OPTIMIZATION_REVIEWS = 50;

export interface OptimizeResult {
  weights: number[];
  reviewCount: number;
  trainingItemCount: number;
  cardCount: number;
  durationMs: number;
  evaluation: { logLoss: number; rmseBins: number } | null;
  currentEvaluation: { logLoss: number; rmseBins: number } | null;
}

export const validRecall = `l.rating IN (1,2,3,4) AND
  COALESCE(json_extract(l.details,'$.anki.type'),-1) NOT IN (4,5) AND NOT (
    COALESCE(json_extract(l.details,'$.anki.type'),-1)=3 AND
    COALESCE(json_extract(l.details,'$.anki.factor'),-1)=0
  )`;

const reviewHistoryFrom = `FROM review_log l JOIN nodes n ON n.id=l.node_id
  JOIN review_cards r ON r.node_id=n.id JOIN review_decks d ON d.id=r.review_deck_id`;
const activeReviewHistory = "n.kind='cloze' AND n.deleted_at IS NULL AND d.deleted_at IS NULL";

const trainingHistory = `l.undone_at IS NULL AND ${activeReviewHistory} AND ${validRecall}
  AND n.id<>'' AND n.id NOT GLOB '*[^0-9]*' AND l.reviewed_at>0 AND l.reviewed_at<1e999`;

export function listOptimizationDecks(
  repository: Repository,
): Array<{ folderId: string; title: string; count: number }> {
  return repository
    .query(`SELECT d.id AS folderId,d.title,count(*) AS count
    ${reviewHistoryFrom} WHERE ${trainingHistory}
    GROUP BY d.id HAVING count(*)>=? ORDER BY count DESC,d.id`)
    .all(MIN_OPTIMIZATION_REVIEWS) as Array<{ folderId: string; title: string; count: number }>;
}

export async function optimizeParameters(
  repository: Repository,
  input: {
    folderId: string | null;
    includeDescendants?: boolean;
    modelVersion: 'FSRS-6' | 'FSRS-7';
    enableShortTerm: boolean;
    currentWeights: number[] | null;
    evaluate?: boolean;
    timezone?: string | number;
    nextDayStartsAt?: number;
    maxRows?: number;
    ignoreRevlogsBefore?: string | number | null;
  },
): Promise<OptimizeResult> {
  const begin = Date.now();
  if (!['FSRS-6', 'FSRS-7'].includes(input.modelVersion)) throw Error(t('FSRS 模型无效。'));

  let binding: any;
  try {
    binding = require('node:module').createRequire(__filename)('@open-spaced-repetition/binding');
  } catch {
    throw Error(t('未找到 FSRS 优化组件（@open-spaced-repetition/binding），请重新安装程序后再试。'));
  }
  const tz = input.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    startAt = input.nextDayStartsAt ?? 4;

  const limit = input.maxRows === undefined ? -1 : Math.max(8, Math.floor(Number(input.maxRows) || 8));

  const conditions = [trainingHistory],
    args: (string | number)[] = [];
  if (input.folderId) {
    conditions.push(input.includeDescendants === false ? 'r.review_deck_id=?' : inReviewDeck);
    args.push(String(input.folderId));
  }
  if (input.ignoreRevlogsBefore) {
    const cutoffMs =
      typeof input.ignoreRevlogsBefore === 'number'
        ? input.ignoreRevlogsBefore
        : /^\d{4}-\d{2}-\d{2}$/.test(String(input.ignoreRevlogsBefore).trim())
          ? Date.parse(String(input.ignoreRevlogsBefore).trim() + 'T00:00:00Z')
          : 0;
    if (Number.isFinite(cutoffMs) && cutoffMs > 0) {
      conditions.push('l.reviewed_at>=?');
      args.push(cutoffMs);
    }
  }
  const rows = repository
    .query(`SELECT l.node_id,l.reviewed_at,l.rating,l.before_state,l.details
    ${reviewHistoryFrom} WHERE ${conditions.join(' AND ')}
    ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT ?`)
    .all(...args, limit) as Record<string, unknown>[];

  const stateOf = (row: Record<string, unknown>, type: unknown): number => {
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
  const cards = new Set<string>();
  for (const row of rows) {
    const id = String(row.node_id),
      rating = Number(row.rating),
      time = Number(row.reviewed_at);
    let details: any;
    try {
      details = JSON.parse(String(row.details || '{}'));
    } catch {}
    const ankiTime = details?.anki?.time;
    const duration = typeof ankiTime === 'number' && ankiTime > 0 ? ankiTime : details?.durationMs;
    const durationMs = typeof duration === 'number' && duration > 0 ? Math.round(duration) : 0;
    lines.push(`${id},${time},${rating},${stateOf(row, details?.anki?.type)},${durationMs}`);
    cards.add(id);
  }
  if (lines.length - 1 < MIN_OPTIMIZATION_REVIEWS)
    throw Error(t('可用复习记录太少（至少 {0} 条），暂不优化。', MIN_OPTIMIZATION_REVIEWS));

  const converted = binding.convertCsvToFsrsItemsWithCardIds(
    new TextEncoder().encode(lines.join('\n')),
    startAt,
    tz,
    input.modelVersion,
  ) as { items: any[]; cardIds: number[] };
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
  return {
    weights,
    evaluation,
    currentEvaluation,
    reviewCount: lines.length - 1,
    trainingItemCount: converted.items.length,
    cardCount: cards.size,
    durationMs: Date.now() - begin,
  };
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
  repository: Repository,
  input: { folderId?: string | null; now?: number } = {},
): RetentionReport {
  const begin = Date.now(),
    now = Number(input.now) || Date.now(),
    day = 86400000;
  const conditions = ['l.undone_at IS NULL', activeReviewHistory, validRecall],
    args: any[] = [];
  if (input.folderId) {
    conditions.push(inReviewDeck);
    args.push(String(input.folderId));
  }

  const rows = repository
    .query(`SELECT l.reviewed_at AS at,l.rating AS rating,
      json_extract(l.before_state,'$.lastReviewAt') AS lastReview,
      CAST(json_extract(l.details,'$.anki.lastIvl') AS REAL) AS ankiLastIvl,
      json_extract(l.details,'$.anki.type') AS ankiType,
      CAST(json_extract(l.after_state,'$.difficulty') AS REAL) AS difficulty
    ${reviewHistoryFrom}
    WHERE ${conditions.join(' AND ')}`)
    .all(...args) as Array<Record<string, unknown>>;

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
