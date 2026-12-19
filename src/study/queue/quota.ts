/** 计算牌组每日复习、新卡与渐进阅读配额。 */
import type { DailySlots, FolderInfo } from '../../core/model';
import type { StudySettings, ReviewSettings } from '../../core/settings';
import { dayStartMs, nextDayStartMs, scheduledIntervalDays } from '../../core/study-day';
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

export function dailySlots(
  context: QuotaContext,
  mode: 'cards' | 'reading' | 'all' = context.active().mode,
): Map<string | null, DailySlots> {
  const { repository, settings, profiles } = context;
  const start = dayStartMs(context.now(), settings.dayStartHour);

  const extraToday = Number(settings.todayExtraDay || 0) === start;
  const extraNew = extraToday ? Number(settings.todayExtraNew || 0) : 0;
  const extraReview = extraToday ? Number(settings.todayExtraReview || 0) : 0;
  const slots = new Map<string | null, DailySlots>();
  for (const id of [null, ...profiles.folders.keys()]) {
    const profile = profiles.resolve(id);
    const baseNew = profile.newPerDay ?? Infinity,
      baseReview = profile.reviewPerDay ?? Infinity;
    slots.set(id, {
      new: baseNew === Infinity ? baseNew : baseNew + extraNew,
      review: baseReview === Infinity ? baseReview : baseReview + extraReview,
      reading: profile.readingPerDay ?? Infinity,
    });
  }

  if (
    [...slots.values()].every(
      slot =>
        (mode === 'cards' || slot.reading === Infinity) &&
        (mode === 'reading' || (slot.new === Infinity && slot.review === Infinity)),
    )
  )
    return slots;

  if (mode !== 'reading') {
    const usage = queryDailyQuotaUsage(repository, start);
    for (const row of usage) {
      for (const id of [null, ...deckChain(profiles, row.folder_id ? String(row.folder_id) : null)]) {
        const remaining = slots.get(id)!;
        remaining.new = Math.max(0, remaining.new - Number(row.newCount));
        const newUsesReview = settings.newCardsIgnoreReviewLimit ? 0 : Number(row.newCount);
        remaining.review = Math.max(0, remaining.review - Number(row.reviewCount) - newUsesReview);
      }
    }
  }

  if (mode !== 'cards') {
    const pushedGlobal = new Set<string>();
    const pushedByFolder = new Map<string, Set<string>>();
    for (const row of queryDailyReadingPushNodes(repository, start, nextDayStartMs(start, settings.dayStartHour))) {
      const nodeId = String(row.node_id);
      pushedGlobal.add(nodeId);
      const folderId = row.folder_id ? String(row.folder_id) : null;
      for (const id of deckChain(profiles, folderId)) {
        let bucket = pushedByFolder.get(id);
        if (!bucket) {
          bucket = new Set<string>();
          pushedByFolder.set(id, bucket);
        }
        bucket.add(nodeId);
      }
    }
    const globalSlot = slots.get(null)!;
    globalSlot.reading = Math.max(0, globalSlot.reading - pushedGlobal.size);
    for (const id of profiles.folders.keys()) {
      const remaining = slots.get(id)!;
      remaining.reading = Math.max(0, remaining.reading - (pushedByFolder.get(id)?.size ?? 0));
      if (!profiles.hasReadingLimitOverride(id)) {
        remaining.reading = Math.min(remaining.reading, globalSlot.reading);
      }
    }
  }

  if (!settings.newCardsIgnoreReviewLimit)
    for (const remaining of slots.values()) remaining.new = Math.min(remaining.new, remaining.review);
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
