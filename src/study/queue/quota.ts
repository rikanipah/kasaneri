/** 计算牌组每日复习、新卡与渐进阅读配额（配额扣减与继承逻辑由共享 Rust 核心 kn-domain 统一实现）。 */
import type { DailySlots, FolderInfo } from '../../core/model';
import { callRustDomain } from '../../core/rust-core';
import type { StudySettings, ReviewSettings } from '../../core/settings';
import { dayStartMs, hostTimeZone, nextDayStartMs, scheduledIntervalDays } from '../../core/study-day';
import type { DeckProfiles } from '../../folders/decks';
import { queryDailyQuotaUsage, queryDailyReadingPushNodes, type QuotaReader } from '../store';

export type { DailySlots };
export { scheduledIntervalDays };

export interface QuotaContext {
  readonly repository: QuotaReader;
  readonly settings: Readonly<
    Pick<
      StudySettings,
      'dayStartHour' | 'todayExtraDay' | 'todayExtraNew' | 'todayExtraReview' | 'newCardsIgnoreReviewLimit'
    >
  >;
  readonly profiles: Readonly<Pick<DeckProfiles, 'hasReadingLimitOverride'>> & {
    readonly folders: ReadonlyMap<string, Readonly<Pick<FolderInfo, 'parentId'>>>;
    readonly resolve: (
      id: string | null,
    ) => Readonly<Pick<ReviewSettings, 'newPerDay' | 'reviewPerDay' | 'readingPerDay'>>;
  };
  readonly now: () => number;
  readonly active: () => { readonly mode: 'cards' | 'reading'; readonly folderId: string | null };
}

export function deckChain(profiles: Pick<QuotaContext['profiles'], 'folders'>, folderId: string | null): string[] {
  const ids: string[] = [];
  for (let id = folderId; id && profiles.folders.has(id); id = profiles.folders.get(id)!.parentId) ids.push(id);
  return ids;
}

function optInt(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : null;
}

export function dailySlots(
  context: QuotaContext,
  mode: 'cards' | 'reading' | 'all' = context.active().mode,
): Map<string | null, DailySlots> {
  const { repository, settings, profiles } = context;
  const now = context.now();
  const start = dayStartMs(now, settings.dayStartHour);
  const globalProfile = profiles.resolve(null);
  const decks = [...profiles.folders.entries()].map(([id, info]) => {
    const p = profiles.resolve(id);
    return {
      id,
      parentId: info.parentId ?? null,
      newPerDay: optInt(p.newPerDay),
      reviewPerDay: optInt(p.reviewPerDay),
      readingPerDay: optInt(p.readingPerDay),
      hasReadingOverride: profiles.hasReadingLimitOverride(id),
    };
  });

  const anyLimited = (p: { newPerDay: number | null; reviewPerDay: number | null; readingPerDay: number | null }) =>
    (mode !== 'cards' && p.readingPerDay !== null) ||
    (mode !== 'reading' && (p.newPerDay !== null || p.reviewPerDay !== null));
  const needUsage =
    anyLimited({
      newPerDay: optInt(globalProfile.newPerDay),
      reviewPerDay: optInt(globalProfile.reviewPerDay),
      readingPerDay: optInt(globalProfile.readingPerDay),
    }) || decks.some(anyLimited);

  const cardUsage =
    needUsage && mode !== 'reading'
      ? queryDailyQuotaUsage(repository, start).map(row => ({
          deckId: row.folder_id ? String(row.folder_id) : null,
          newCount: Math.trunc(Number(row.newCount) || 0),
          reviewCount: Math.trunc(Number(row.reviewCount) || 0),
        }))
      : [];

  const readingPushes =
    needUsage && mode !== 'cards'
      ? queryDailyReadingPushNodes(repository, start, nextDayStartMs(start, settings.dayStartHour)).map(row => ({
          nodeId: String(row.node_id),
          folderId: row.folder_id ? String(row.folder_id) : null,
        }))
      : [];

  const entries = callRustDomain<
    Array<{
      id: string | null;
      newRemaining: number | null;
      reviewRemaining: number | null;
      readingRemaining: number | null;
    }>
  >('computeDailySlots', {
    nowMs: Math.trunc(now),
    dayStartHour: Math.max(0, Math.min(23, Math.trunc(settings.dayStartHour))),
    tz: hostTimeZone(),
    todayExtraDay: Math.trunc(Number(settings.todayExtraDay || 0)),
    todayExtraNew: Math.trunc(Number(settings.todayExtraNew || 0)),
    todayExtraReview: Math.trunc(Number(settings.todayExtraReview || 0)),
    ignoreReviewLimit: Boolean(settings.newCardsIgnoreReviewLimit),
    mode,
    globalNewPerDay: optInt(globalProfile.newPerDay),
    globalReviewPerDay: optInt(globalProfile.reviewPerDay),
    globalReadingPerDay: optInt(globalProfile.readingPerDay),
    decks,
    cardUsage,
    readingPushes,
  });

  const slots = new Map<string | null, DailySlots>();
  for (const e of entries) {
    slots.set(e.id, {
      new: e.newRemaining ?? Infinity,
      review: e.reviewRemaining ?? Infinity,
      reading: e.readingRemaining ?? Infinity,
    });
  }
  return slots;
}

export function quotaChain(
  context: Pick<QuotaContext, 'active'> & {
    readonly profiles: Pick<QuotaContext['profiles'], 'folders' | 'hasReadingLimitOverride'>;
  },
  folderId: string | null,
  slots: ReadonlyMap<string | null, DailySlots>,
): DailySlots[] {
  const chain: Array<string | null> = deckChain(context.profiles, folderId);
  const active = context.active();
  if (!active.folderId || (active.mode === 'reading' && !context.profiles.hasReadingLimitOverride(folderId))) {
    chain.push(null);
  }
  return chain.map(id => slots.get(id)!);
}

export function hasDailyQuota(
  context: QuotaContext,
  folderId: string | null,
  stage: number,
  slots?: Map<string | null, DailySlots>,
  dueAt = 0,
  dayLearning?: number,
): boolean {
  const interday =
    (stage === 1 || stage === 3) &&
    (dayLearning === undefined
      ? dueAt > 0 && dueAt >= nextDayStartMs(context.now(), context.settings.dayStartHour)
      : dayLearning === 1);
  const kind =
    context.active().mode === 'reading' ? 'reading' : stage === 0 ? 'new' : stage === 2 || interday ? 'review' : null;
  return !kind || quotaChain(context, folderId, slots ?? dailySlots(context)).every(remaining => remaining[kind] > 0);
}
