/** Anki 对齐的统计聚合编排：按卡快照、历史事实与牌组列表组装展示载荷。 */
import { isReviewDeckId, type AnkiStatsExtra, type AnkiStatsPayload } from '../../core/model';
import { iterateClozeStatsRows, iterateReviewBuckets } from '../store';
import type { StatsContext } from './stats';
import { aggregateCardSnapshot } from './stats-card-snapshot';
import { aggregateReviewFacts, createStatsWindows, studyDayDateKey } from './stats-review-facts';

export type {
  AddedDaysData,
  AnkiStatsExtra,
  AnkiStatsPayload,
  AnswerButtonsData,
  ButtonGroupCounts,
  CardCountSet,
  CardCountsData,
  DistributionData,
  FutureDueData,
  HourStat,
  HourlyBreakdownData,
  RetrievabilityData,
  ReviewDayBucket,
  ReviewsData,
  TodayDetail,
  TrueRetentionBucket,
  TrueRetentionData,
} from '../../core/model';
export { studyDayDateKey };

export interface StatsFilter {
  where: string;
  args: Array<string | number | null>;
}

export function computeAnkiStats(
  context: StatsContext,
  scope: string,
  args: unknown[],
  span: 'year' | 'all',
  options?: { fromMs?: number; isGlobal?: boolean },
): AnkiStatsPayload & { extra: AnkiStatsExtra } {
  const now = context.now();
  const hour = context.pool.getSettings().dayStartHour;
  const windows = createStatsWindows(now, hour, span, options?.fromMs ?? 0);

  const profiles = context.pool.getProfiles();
  const schedulerCache = new Map<string, ReturnType<StatsContext['pool']['schedulerForDeck']>>();
  const cards = aggregateCardSnapshot(iterateClozeStatsRows(context.store.repository, scope, args), {
    now,
    hour,
    todayStart: windows.todayStart,
    resolveFsrsVersion: deckId => profiles.resolve(deckId).fsrsVersion,
    forgettingCurve: (deckId, card, lastReviewAt, nowDate, elapsedDays) => {
      let scheduler = schedulerCache.get(deckId);
      if (!scheduler) {
        scheduler = context.pool.schedulerForDeck(deckId);
        schedulerCache.set(deckId, scheduler);
      }
      const elapsed = elapsedDays ?? Math.max(0, scheduler.chrono.difference(lastReviewAt, nowDate));
      return scheduler.model.forgettingCurve(card, elapsed);
    },
  });

  const history = aggregateReviewFacts(iterateReviewBuckets(context.store.repository, scope, args, now), windows);

  const decks = [...context.pool.getProfiles().folders.keys()]
    .filter(isReviewDeckId)
    .map(id => ({ id, path: context.pool.getProfiles().configuration(id).path }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));

  return {
    span,
    todayDetail: history.todayDetail,
    futureDue: cards.futureDue,
    studyToday: windows.studyToday,
    calendar: history.calendar,
    reviews: history.reviews,
    cardCounts: cards.cardCounts,
    intervals: cards.intervals,
    stability: cards.stability,
    difficulty: cards.difficulty,
    retrievability: cards.retrievability,
    trueRetention: history.trueRetention,
    hourlyBreakdown: history.hourlyBreakdown,
    answerButtons: history.answerButtons,
    addedDays: cards.addedDays,
    decks,
    extra: {
      daily: history.daily,
      ratings: history.ratings,
      buttons: history.buttons,
      hourly: history.hourly,
      today: history.today,
      studiedDays: history.studiedDays,
      intervalBuckets: cards.intervalBuckets,
      stabilityBuckets: cards.stabilityBuckets,
      difficultyBuckets: cards.difficultyBuckets,
    },
  };
}
