/** 检测卡复习队列规划、紧急学习步查找与考前突击筛选。 */
import { isReviewDeckId, type DailySlots, type StudySnapshot } from '../../core/model';
import { dayStartMs } from '../../core/study-day';
import { availableByFolder, dailySlots, type QuotaContext, type StatsContext } from '../analytics';
import { INCREMENTAL_ENABLE_THRESHOLD, type QueueDeckBuckets } from '../cache-bus';
import { buildQueue, cardStudyScope, type QueueContext, reviewQueueCounts } from '../queue';
import {
  type FilteredClozeFilter,
  inStudyTransaction,
  loadBalanceStamp,
  queryLearnAheadClozeIds,
  queryNextReviewBoundary,
  queryNextReviewDueAt,
  queryUrgentLearningClozeId,
  type StudyStore,
  unlockedFilter,
} from '../store';

export function buildReviewCandidates(context: QueueContext): string[] {
  return buildQueue(context);
}

export function buildFilteredQueue(
  store: Pick<StudyStore, 'queryFilteredClozeIds'>,
  filter: FilteredClozeFilter,
  now: number,
): string[] {
  return store.queryFilteredClozeIds(filter, now);
}

export function findUrgentLearningCloze(
  store: { readonly repository: Parameters<typeof queryUrgentLearningClozeId>[0] },
  blockedJson: string,
  folderId: string | null,
  now: number,
): string | null {
  const lock = unlockedFilter(blockedJson, 'r.node_id');
  const cardScope = cardStudyScope(folderId);
  return queryUrgentLearningClozeId(store.repository, lock, cardScope, now);
}

export function findLearnAheadCloze(
  store: { readonly repository: Parameters<typeof queryLearnAheadClozeIds>[0] },
  blockedJson: string,
  folderId: string | null,
  now: number,
  learnAheadMs: number,
  lastGradedId?: string,
): string | null {
  if (learnAheadMs <= 0) return null;
  const lock = unlockedFilter(blockedJson, 'r.node_id');
  const cardScope = cardStudyScope(folderId);
  const aheadRows = queryLearnAheadClozeIds(store.repository, lock, cardScope, now, learnAheadMs);
  return aheadRows.find(id => id !== lastGradedId) ?? aheadRows[0] ?? null;
}

export function nextReviewDueAt(
  store: { readonly repository: Parameters<typeof queryNextReviewDueAt>[0] },
  blockedJson: string,
  folderId: string | null,
): number | null {
  const lock = unlockedFilter(blockedJson, 'r.node_id');
  const cardScope = cardStudyScope(folderId);
  return queryNextReviewDueAt(store.repository, lock, cardScope);
}

export function computeReviewSessionCounts(
  quota: QuotaContext,
  stats: StatsContext,
  counts: Pick<import('../cache-bus').StudyCacheHub<unknown>['counts'], 'getQueueCounts' | 'setQueueCounts'>,
  folderId: string | null,
  blockedJson: string,
  learnAheadMs: number,
): StudySnapshot['counts'] {
  const slots = dailySlots(quota);
  const now = quota.now();
  const dayStart = dayStartMs(now, quota.settings.dayStartHour);
  const scopeKey = folderId ?? '__all__';
  const repository = stats.store.repository;
  const standalone = !inStudyTransaction(repository);
  const stamp = standalone ? loadBalanceStamp(repository) : '';
  const cached = standalone ? counts.getQueueCounts(scopeKey, blockedJson, dayStart, learnAheadMs, now, stamp) : null;

  const direct = new Map<string, DailySlots>();
  const dayLearningByDeck = new Map<string, number>();
  let intradayLearning = 0;

  if (cached) {
    for (const [id, buckets] of cached.decks) {
      if (buckets.fresh || buckets.review) {
        direct.set(id, { new: buckets.fresh, review: buckets.review, reading: 0 });
      }
      intradayLearning += buckets.intradayLearning;
      if (buckets.dayLearning > 0) dayLearningByDeck.set(id, buckets.dayLearning);
    }
  } else {
    const computed = reviewQueueCounts(quota, blockedJson, learnAheadMs);
    for (const [id, entry] of computed.direct) direct.set(id, { ...entry });
    intradayLearning = computed.intradayLearning;
    for (const [id, count] of computed.dayLearningByDeck) dayLearningByDeck.set(id, count);

    if (standalone) {
      let totalDue = 0;
      const decks = new Map<string, QueueDeckBuckets>();
      const deckIds = new Set([
        ...computed.direct.keys(),
        ...computed.dayLearningByDeck.keys(),
        ...computed.intradayLearningByDeck.keys(),
      ]);
      for (const id of deckIds) {
        const entry = computed.direct.get(id);
        const fresh = entry?.new ?? 0;
        const review = entry?.review ?? 0;
        const il = computed.intradayLearningByDeck.get(id) ?? 0;
        const dl = computed.dayLearningByDeck.get(id) ?? 0;
        totalDue += fresh + review + il + dl;
        decks.set(id, { fresh, review, intradayLearning: il, dayLearning: dl });
      }
      if (totalDue >= INCREMENTAL_ENABLE_THRESHOLD) {
        counts.setQueueCounts({
          scopeKey,
          blockedJson,
          dayStart,
          learnAheadMs,
          stamp: loadBalanceStamp(repository),
          nextBoundaryAt: queryNextReviewBoundary(repository, now, now + learnAheadMs),
          totalDue,
          decks,
        });
      }
    }
  }
  const deckId = folderId && isReviewDeckId(folderId) ? folderId : null;
  if (folderId && !deckId) slots.set(null, { new: Infinity, review: Infinity, reading: Infinity });
  let dayLearning = 0;
  for (const [id, count] of dayLearningByDeck) {
    const revSlot = Math.max(0, slots.get(id)?.review ?? Infinity);
    const rootRevSlot =
      deckId === null
        ? Math.max(0, slots.get(null)?.review ?? Infinity)
        : Math.max(0, slots.get(deckId)?.review ?? Infinity);
    const allowed = Math.min(count, revSlot, rootRevSlot);
    dayLearning += allowed;
    const entry = direct.get(id);
    if (entry && revSlot !== Infinity) entry.review = Math.min(entry.review, Math.max(0, revSlot - allowed));
  }
  const available = availableByFolder(stats, slots, direct).get(deckId);
  return {
    new: available?.new ?? 0,
    learning: intradayLearning + dayLearning,
    review: available?.review ?? 0,
    readingDue: 0,
  };
}
