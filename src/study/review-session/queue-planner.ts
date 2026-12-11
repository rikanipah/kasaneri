/** 检测卡复习队列规划、紧急学习步查找与考前突击筛选。 */
import { isReviewDeckId, type StudySnapshot } from '../../core/model';
import { availableByFolder, dailySlots, type QuotaContext, type StatsContext } from '../analytics';
import { buildQueue, cardStudyScope, type QueueContext, reviewQueueCounts } from '../queue';
import { unlockedFilter } from '../store';
import {
  type FilteredClozeFilter,
  queryLearnAheadClozeIds,
  queryNextReviewDueAt,
  queryUrgentLearningClozeId,
  type StudyStore,
} from '../store';

export function buildReviewCandidates(context: QueueContext): string[] {
  return buildQueue(context);
}

export function buildFilteredQueue(store: StudyStore, filter: FilteredClozeFilter, now: number): string[] {
  return store.queryFilteredClozeIds(filter, now);
}

export function findUrgentLearningCloze(
  store: StudyStore,
  blockedJson: string,
  folderId: string | null,
  now: number,
): string | null {
  const lock = unlockedFilter(blockedJson, 'r.node_id');
  const cardScope = cardStudyScope(folderId);
  return queryUrgentLearningClozeId(store.repository, lock, cardScope, now);
}

export function findLearnAheadCloze(
  store: StudyStore,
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

export function nextReviewDueAt(store: StudyStore, blockedJson: string, folderId: string | null): number | null {
  const lock = unlockedFilter(blockedJson, 'r.node_id');
  const cardScope = cardStudyScope(folderId);
  return queryNextReviewDueAt(store.repository, lock, cardScope);
}

export function computeReviewSessionCounts(
  quota: QuotaContext,
  stats: StatsContext,
  folderId: string | null,
  blockedJson: string,
  learnAheadMs: number,
): StudySnapshot['counts'] {
  const slots = dailySlots(quota);
  const { direct, intradayLearning, dayLearningByDeck } = reviewQueueCounts(quota, blockedJson, learnAheadMs);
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
