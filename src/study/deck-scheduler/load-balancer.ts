/** 间隔抖动与 Easy Days / 关联卡错峰负载均衡器。 */
import type { Material } from '../../core/model';
import type { StudySettings } from '../../core/settings';
import { dayStartMs, offsetStudyDayStart, studyDayInterval } from '../../core/study-day';
import { resolveThreeLayerInterval } from '../../core/study-interval';
import type { Repository } from '../../core/model';
import { constrainedFuzzBounds, stableRandom } from './fuzz';
import { inStudyTransaction, loadBalanceStamp, queryLoadBalanceCounts, queryRelatedDueOffsets } from '../store';

export type LoadBalanceCache = { dayStart: number; counts: Map<string, Map<number, number>> };

/** 复习间隔落定结果：算法层保持不变，实际层由 fuzz、轻松日与负载均衡共同决定。 */
export interface ReviewIntervalResolution {
  readonly algorithmIntervalDays: number;
  readonly algorithmRoundedDays: number;
  readonly algorithmDueAt: number;
  readonly actualIntervalDays: number;
  readonly actualDueAt: number;
  readonly source: 'load-balance' | 'fuzz' | 'ideal';
}

export interface ReviewIntervalRequest {
  /** 核心排程算法直接算出的理想间隔（学习日，可保留小数）。 */
  readonly algorithmIntervalDays: number;
  /** 安全调整范围下界（正常评价含 fuzz 单调与四档顺序约束）。 */
  readonly minimumDays: number;
  /** 安全调整范围上界（最大复习间隔）。 */
  readonly maximumDays: number;
  /** 排程起算时刻：正常评价为评价时刻，批量重排为上次复习时刻。 */
  readonly baseNow: number;
  /** 当前时刻，仅用于判断能否复用今天起算的 [0,100) 短缓存。 */
  readonly currentNow: number;
  readonly reps: number;
  /** 仅本次重排有效，负载已扣除本批候选，不能再次扣除本卡。 */
  readonly batch?: {
    pending: ReadonlySet<string>;
    planned?: ReadonlyMap<string, number>;
    loads: Map<string, Map<number, number>>;
    related?: readonly { id: string; dueAt: number }[];
    size?: number;
  };
  /** 批量重排时排除本卡当前到期桶，避免把自身旧排程当作他人负载。 */
  readonly excludeDueAt?: number | null;
}

export class LoadBalancer {
  private cache: LoadBalanceCache | null = null;
  private stamp = '';

  constructor(
    private readonly repository: Repository,
    private readonly settings: () => StudySettings,
    private readonly presetKeyFor: (folderId: string | null) => string,
    private readonly easyDaysFor: (deckId: string) => StudySettings['easyDays'] = () => settings().easyDays,
  ) {}

  invalidate(): void {
    this.cache = null;
  }

  // 仅普通单卡评分可沿用已扣除旧日期、加入新日期的桶。提交失败由外层丢弃。
  beforeGrade(): LoadBalanceCache | null {
    if (this.cache && this.stamp !== loadBalanceStamp(this.repository)) this.invalidate();
    return this.cache;
  }

  finishGrade(previous: LoadBalanceCache | null): void {
    if (previous && previous === this.cache) this.stamp = loadBalanceStamp(this.repository);
    else this.invalidate();
  }

  counts(now: number): LoadBalanceCache {
    const hour = this.settings().dayStartHour;
    const dayStart = dayStartMs(now, hour);
    const stamp = loadBalanceStamp(this.repository);
    if (this.cache?.dayStart === dayStart && this.stamp === stamp) return this.cache;
    const counts = this.collectCounts(
      queryLoadBalanceCounts(this.repository, dayStart, offsetStudyDayStart(now, hour, 100)),
      dayStart,
      hour,
    );
    // SQLite 回滚不回退 total_changes，事务内新建的统计不能留给后续请求。
    this.stamp = inStudyTransaction(this.repository) ? '' : stamp;
    this.cache = { dayStart, counts };
    return this.cache;
  }

  adjust(presetKey: string, stage: unknown, enabled: unknown, dueAt: unknown, delta: number): void {
    const cache = this.cache;
    if (!cache) return;
    if (Number(stage) !== 2 || !Number(enabled)) return;
    const at = Number(dueAt);
    if (!Number.isFinite(at)) return;
    const day = studyDayInterval(cache.dayStart, at, this.settings().dayStartHour);
    // 短缓存只覆盖 [0,100) 学习日；更远的日期由长窗按需查询直接读取真实负载。
    if (day < 0 || day >= 100) return;
    let bucket = cache.counts.get(presetKey);
    if (!bucket) cache.counts.set(presetKey, (bucket = new Map()));
    const next = (bucket.get(day) || 0) + delta;
    if (next < 0) return this.invalidate();
    if (next > 0) bucket.set(day, next);
    else {
      bucket.delete(day);
      if (!bucket.size) cache.counts.delete(presetKey);
    }
  }

  reviewIntervalDays(
    node: Material,
    reviewDeckId: string,
    algorithmIntervalDays: number,
    minimumDays: number,
    maximumDays: number,
    now: number,
    reps: number,
  ): number {
    return this.resolveReviewInterval(node.id, reviewDeckId, {
      algorithmIntervalDays,
      minimumDays,
      maximumDays,
      baseNow: now,
      currentNow: now,
      reps,
    }).actualIntervalDays;
  }

  /** 正常评价与批量重排共用同一套 fuzz、轻松日与负载均衡规则，仅起算日与当前日可分离。 */
  resolveReviewInterval(
    nodeId: string,
    reviewDeckId: string,
    request: ReviewIntervalRequest,
  ): ReviewIntervalResolution {
    const settings = this.settings();
    const hour = settings.dayStartHour;
    const maximumDays = Math.max(1, Math.round(Number(request.maximumDays) || 1));
    const minimumDays = Math.max(1, Math.min(maximumDays, Math.round(Number(request.minimumDays) || 1)));
    const algorithmIntervalDays = request.algorithmIntervalDays;
    const ideal = Math.min(maximumDays, Math.max(minimumDays, Math.round(algorithmIntervalDays)));
    const [lower, upper] = constrainedFuzzBounds(algorithmIntervalDays, minimumDays, maximumDays);
    const balanced = this.balancedInterval(
      nodeId,
      this.presetKeyFor(reviewDeckId),
      this.easyDaysFor(reviewDeckId),
      lower,
      upper,
      request.baseNow,
      request.currentNow,
      request.reps,
      ideal,
      request.excludeDueAt,
      request.batch,
    );
    let actualDays: number;
    let source: ReviewIntervalResolution['source'];
    if (balanced !== null) {
      actualDays = balanced;
      source = 'load-balance';
    } else if (settings.reviewFuzz === false || upper <= lower) {
      actualDays = ideal;
      source = 'ideal';
    } else {
      const factor = stableRandom(String(nodeId) + '|' + String(request.reps));
      actualDays = lower + Math.floor(factor * (1 + upper - lower));
      source = 'fuzz';
    }
    const layers = resolveThreeLayerInterval({
      baseNow: request.baseNow,
      dayStartHour: hour,
      algorithmIntervalDays,
      actualDays,
      minimumDays: 1,
      maximumDays,
    });
    return {
      algorithmIntervalDays,
      algorithmRoundedDays: layers.algorithm.algorithmDays,
      algorithmDueAt: layers.algorithm.algorithmDueAt,
      actualIntervalDays: layers.actual.actualDays,
      actualDueAt: layers.actual.actualDueAt,
      source,
    };
  }

  private collectCounts(
    rows: Iterable<{ deckId: string; dueAt: number; count: number }>,
    dayStart: number,
    hour: number,
    onlyPresetKey?: string,
  ): Map<string, Map<number, number>> {
    const counts = new Map<string, Map<number, number>>();
    for (const row of rows) {
      const key = this.presetKeyFor(String(row.deckId));
      if (onlyPresetKey !== undefined && key !== onlyPresetKey) continue;
      const day = studyDayInterval(dayStart, Number(row.dueAt), hour);
      let bucket = counts.get(key);
      if (!bucket) counts.set(key, (bucket = new Map()));
      bucket.set(day, (bucket.get(day) || 0) + Number(row.count));
    }
    return counts;
  }

  /** 只按候选闭区间 [lower, upper] 读取真实负载；SQL 右端为上界次日，用完即弃不写入短缓存。 */
  private readPresetRange(presetKey: string, baseNow: number, lower: number, upper: number): Map<number, number> {
    const hour = this.settings().dayStartHour;
    const baseDayStart = dayStartMs(baseNow, hour);
    const fromDay = Math.max(0, lower);
    const rows = queryLoadBalanceCounts(
      this.repository,
      offsetStudyDayStart(baseNow, hour, fromDay),
      offsetStudyDayStart(baseNow, hour, upper + 1),
    );
    return this.collectCounts(rows, baseDayStart, hour, presetKey).get(presetKey) ?? new Map<number, number>();
  }

  private balancedInterval(
    nodeId: string,
    presetKey: string,
    easyDays: StudySettings['easyDays'],
    lower: number,
    upper: number,
    baseNow: number,
    currentNow: number,
    reps: number,
    ideal: number,
    excludeDueAt?: number | null,
    batch?: ReviewIntervalRequest['batch'],
  ): number | null {
    if (this.settings().loadBalance !== true) return null;
    if (upper <= lower) return null;
    const hour = this.settings().dayStartHour;
    const baseDayStart = dayStartMs(baseNow, hour);
    const todayDayStart = dayStartMs(currentNow, hour);
    // 短间隔沿用今天起算的 [0,100) 缓存；长间隔或起算日不是今天时按候选闭区间窄查，绝不把未统计日当作空载。
    const perDay = batch
      ? undefined
      : ideal <= 90 && upper < 100 && baseDayStart === todayDayStart
        ? this.counts(currentNow).counts.get(presetKey)
        : this.readPresetRange(presetKey, baseNow, lower, upper);
    const excludedDay =
      !batch && excludeDueAt !== undefined && excludeDueAt !== null && Number.isFinite(excludeDueAt)
        ? studyDayInterval(baseDayStart, excludeDueAt, hour)
        : null;
    const relatedOffsets = this.relatedDueOffsets(
      nodeId, baseNow, lower - 5, upper + 5, batch?.pending, batch?.planned, batch?.related,
    );
    const candidates: { offset: number; weight: number; pressure: number }[] = [];
    let lightest = Infinity;
    let total = 0;
    for (let offset = lower; offset <= upper; offset++) {
      const loaded = batch
        ? (batch.loads.get(presetKey)?.get(offsetStudyDayStart(baseNow, hour, offset)) ?? 0)
        : (perDay?.get(offset) ?? 0);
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
    if ((batch?.size ?? 0) <= 1 || regular.pressure <= lightest + 1) return regular.offset;
    let sum = 0;
    for (const candidate of candidates) if (candidate.pressure === lightest) sum += candidate.weight;
    return choose(lightest, sum, stableRandom(seed + '|spread')).offset;
  }

  private relatedDueOffsets(
    nodeId: string,
    baseNow: number,
    minOffset: number,
    maxOffset: number,
    pending?: ReadonlySet<string>,
    planned?: ReadonlyMap<string, number>,
    related?: readonly { id: string; dueAt: number }[],
  ): number[] {
    const hour = this.settings().dayStartHour;
    const startMs = offsetStudyDayStart(baseNow, hour, Math.max(0, minOffset));
    const endMs = offsetStudyDayStart(baseNow, hour, maxOffset + 1);
    return queryRelatedDueOffsets(this.repository, nodeId, startMs, endMs, pending, planned, related).map(dueAt =>
      studyDayInterval(dayStartMs(baseNow, hour), dueAt, hour),
    );
  }
}
