/** 计算牌组每日复习、新卡与渐进阅读配额。 */
import type { DailySlots } from '../../core/model';
import type { StudySettings } from '../../core/settings';
import { dayStartMs, nextDayStartMs, scheduledIntervalDays } from '../../core/study-day';
import type { Repository } from '../../data/database';
import type { DeckProfiles } from '../../folders/decks';
import { queryDailyQuotaUsage } from '../store';

export type { DailySlots };
export { scheduledIntervalDays };

export interface QuotaContext {
  repository: Repository;
  settings: StudySettings;
  profiles: DeckProfiles;
  now(): number;
  active(): { mode: 'cards' | 'reading'; folderId: string | null };
}

export function deckChain(profiles: DeckProfiles, folderId: string | null): string[] {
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

  const usage = queryDailyQuotaUsage(repository, start);
  for (const row of usage) {
    for (const id of [null, ...deckChain(profiles, row.folder_id ? String(row.folder_id) : null)]) {
      const remaining = slots.get(id)!;
      remaining.new = Math.max(0, remaining.new - Number(row.newCount));
      const newUsesReview = settings.newCardsIgnoreReviewLimit ? 0 : Number(row.newCount);
      remaining.review = Math.max(0, remaining.review - Number(row.reviewCount) - newUsesReview);
      remaining.reading = Math.max(0, remaining.reading - Number(row.readingCount));
    }
  }

  if (!settings.newCardsIgnoreReviewLimit)
    for (const remaining of slots.values()) remaining.new = Math.min(remaining.new, remaining.review);
  return slots;
}

export function quotaChain(
  context: QuotaContext,
  folderId: string | null,
  slots: Map<string | null, DailySlots>,
): DailySlots[] {
  const chain: Array<string | null> = deckChain(context.profiles, folderId);
  if (!context.active().folderId) chain.push(null);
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
