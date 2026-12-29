/** 全端学习日和实际日，共用 UTC 日历。 */
import { callRustDomain, requireRustCore } from './rust-core';

/** 兼容现有共享调用入口，设备时区只在界面层使用。 */
export function hostTimeZone(): string {
  return 'UTC';
}

function safeHour(hour: number): number {
  return Number.isFinite(hour) ? Math.max(0, Math.min(23, Math.trunc(hour))) : 0;
}

export function dayStartMs(now: number, hour: number): number {
  return requireRustCore().studyDayStartMs(now, safeHour(hour), hostTimeZone());
}

export function offsetStudyDayStart(now: number, hour: number, days: number): number {
  return requireRustCore().studyOffsetDayStartMs(now, safeHour(hour), days, hostTimeZone());
}

export type PropDueBounds =
  | { readonly kind: 'alwaysFalse' }
  | { readonly kind: 'alwaysTrue' }
  | { readonly kind: 'range'; readonly minInclusive: number; readonly maxExclusive: number }
  | { readonly kind: 'outsideRange'; readonly minInclusive: number; readonly maxExclusive: number }
  | { readonly kind: 'atLeast'; readonly minInclusive: number }
  | { readonly kind: 'before'; readonly maxExclusive: number };

/** 相对到期日检索的学习日差边界，由共享 Rust 核心按本地日历统一计算。 */
export function propDueBounds(now: number, hour: number, op: string, value: number): PropDueBounds {
  return callRustDomain<PropDueBounds>('propDueBounds', {
    nowMs: Math.trunc(now),
    hour: safeHour(hour),
    op,
    value,
    tz: hostTimeZone(),
  });
}

/** 同一学习日的随机排序种子稳定，不随 UTC 午夜、时区偏移和夏令时切换。 */
export function studyDayIndex(now: number, hour: number): number {
  return requireRustCore().studyDayIndex(now, safeHour(hour), hostTimeZone());
}

export function nextDayStartMs(now: number, hour: number): number {
  return offsetStudyDayStart(now, hour, 1);
}

export function studyDayInterval(from: number, to: number, hour: number): number {
  return requireRustCore().studyDayInterval(from, to, safeHour(hour), hostTimeZone());
}

export interface StudyDayOffsetInfo {
  readonly offset: number;
  readonly startMs: number;
  readonly dateKey: string;
}

/** 批量解析多个学习日偏移的起点时间戳与日期键，避免循环跨桥往返。 */
export function studyDayOffsetsBatch(now: number, hour: number, offsets: readonly number[]): StudyDayOffsetInfo[] {
  if (!offsets.length) return [];
  return callRustDomain<StudyDayOffsetInfo[]>('studyDayOffsetsBatch', {
    nowMs: Math.trunc(now),
    hour: safeHour(hour),
    offsets: offsets.map(d => Math.trunc(d)),
    tz: hostTimeZone(),
  });
}

export interface StudyDayBucketInfo {
  readonly dateKey: string;
  readonly dayOffset: number;
  readonly prevSecondDayOffset: number;
  readonly localHour: number;
}

const MAX_LOCATOR_BUCKETS = 65_536;

/** 按 15 分钟桶缓存UTC 学习日定位，兼顾跨夏令时严格精确与大库统计零重复 Date 分配。 */
export function createStudyDayLocator(todayStart: number, hour: number) {
  const h = safeHour(hour);
  const tz = hostTimeZone();
  const bucketCache = new Map<number, StudyDayBucketInfo>();

  const storeBucket = (bucket: number, info: StudyDayBucketInfo) => {
    if (bucketCache.size >= MAX_LOCATOR_BUCKETS) bucketCache.clear();
    bucketCache.set(bucket, info);
  };

  const getBucket = (bucket: number): StudyDayBucketInfo => {
    const hit = bucketCache.get(bucket);
    if (hit) return hit;
    const rows = callRustDomain<Array<StudyDayBucketInfo & { bucket: number }>>('studyDayBucketsBatch', {
      todayStartMs: Math.trunc(todayStart),
      hour: h,
      buckets: [bucket],
      tz,
    });
    const row = rows[0];
    const info: StudyDayBucketInfo = {
      dateKey: row.dateKey,
      dayOffset: row.dayOffset,
      prevSecondDayOffset: row.prevSecondDayOffset,
      localHour: row.localHour,
    };
    storeBucket(bucket, info);
    return info;
  };

  return {
    getBucket,
    preloadBuckets(buckets: readonly number[]): void {
      const seen = new Set<number>();
      const missing: number[] = [];
      for (const b of buckets) {
        if (!bucketCache.has(b) && !seen.has(b)) {
          seen.add(b);
          missing.push(b);
        }
      }
      if (!missing.length) return;
      const rows = callRustDomain<Array<StudyDayBucketInfo & { bucket: number }>>('studyDayBucketsBatch', {
        todayStartMs: Math.trunc(todayStart),
        hour: h,
        buckets: missing,
        tz,
      });
      for (const row of rows) {
        storeBucket(row.bucket, {
          dateKey: row.dateKey,
          dayOffset: row.dayOffset,
          prevSecondDayOffset: row.prevSecondDayOffset,
          localHour: row.localHour,
        });
      }
    },
    dayOffset(ms: number): number {
      return getBucket(Math.floor(ms / 900000)).dayOffset;
    },
    dateKey(ms: number): string {
      return getBucket(Math.floor(ms / 900000)).dateKey;
    },
  };
}

function normalizeTimeInput(value: number | string | Date | null | undefined): number | string | null {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string') return value;
  return null;
}

export interface ScheduledIntervalInput {
  finalIntervalDays?: number;
  scheduledDays?: number;
  state?: number;
  dayLearning?: number;
  lastReviewAt?: number | string | Date | null;
  dueAt?: number | string | Date | null;
}

function serializeIntervalState(state: ScheduledIntervalInput) {
  return {
    finalIntervalDays:
      typeof state.finalIntervalDays === 'number' && Number.isFinite(state.finalIntervalDays)
        ? state.finalIntervalDays
        : null,
    scheduledDays:
      typeof state.scheduledDays === 'number' && Number.isFinite(state.scheduledDays) ? state.scheduledDays : null,
    state: typeof state.state === 'number' ? state.state : null,
    dayLearning: typeof state.dayLearning === 'number' ? state.dayLearning : null,
    lastReviewAt: normalizeTimeInput(state.lastReviewAt),
    dueAt: normalizeTimeInput(state.dueAt),
  };
}

export function scheduledIntervalDays(state: ScheduledIntervalInput, queueDueAt: number, hour: number): number {
  return callRustDomain<number>('scheduledIntervalDays', {
    state: serializeIntervalState(state),
    queueDueAt: Number.isFinite(queueDueAt) ? Math.trunc(queueDueAt) : 0,
    hour: safeHour(hour),
    tz: hostTimeZone(),
  });
}

/** 批量计算多张卡片的计划间隔天数（单次跨桥，供统计分块流式消费复用）。 */
export function scheduledIntervalDaysBatch(
  items: readonly { state: ScheduledIntervalInput; queueDueAt: number }[],
  hour: number,
): number[] {
  if (!items.length) return [];
  return callRustDomain<number[]>('scheduledIntervalDaysBatch', {
    items: items.map(item => ({
      state: serializeIntervalState(item.state),
      queueDueAt: Number.isFinite(item.queueDueAt) ? Math.trunc(item.queueDueAt) : 0,
    })),
    hour: safeHour(hour),
    tz: hostTimeZone(),
  });
}

/** 严格校验公历日期，避免把无效月日顺延到下个月。 */
export function validStudyDate(value: string): boolean {
  return requireRustCore().studyValidDate(value);
}

/** 训练与回放的学习日起点。数字时间戳保持原义，数字时区为 UTC 以东分钟。 */
export function studyHistoryCutoff(
  value: string | number | null | undefined,
  hour: number,
  timezone?: string | number,
): number {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  if (typeof value !== 'string' || !Number.isInteger(hour) || hour < 0 || hour > 23) return 0;
  const tz =
    timezone === undefined
      ? hostTimeZone()
      : typeof timezone === 'number'
        ? Number.isFinite(timezone)
          ? String(Math.trunc(timezone))
          : null
        : timezone;
  if (typeof timezone === 'number' && !Number.isFinite(timezone)) return 0;
  return requireRustCore().studyHistoryCutoff(value, hour, tz);
}
