/** 在清除裁决事务内仅按新增评价重算，绝不采用冲突端的前后快照。 */
import { t } from '../core/i18n';
import type { Repository } from '../core/model';
import { insertReviewLog, updateReviewCard } from '../sync/store';
import { calculateSingleGrade, defaultReviewIntervalDays, type DeckSchedulerPool } from './deck-scheduler';
import { getReviewCard } from './store';

// 调度器只能异步初始化。沿用各资料库的生效配置池，避免在同步事务中等待或串用其他库的参数。
const pools = new WeakMap<Repository, DeckSchedulerPool>();

export function bindClearReplayPool(db: Repository, pool: DeckSchedulerPool): void {
  pools.set(db, pool);
}

function invalid(): never {
  throw Error(t('同步中的排程状态无效。'));
}

/** 调用者已确认清除边界、后续操作及事实顺序；同毫秒沿用确认顺序。任何冲突都必须回滚外层事务。 */
export function replayClearedRatings(
  db: Repository,
  id: string,
  facts: { eventId: string; at: number; rating: number }[],
): void {
  if (!facts.length) return;
  const pool = pools.get(db);
  const node = db.getNode(id);
  const card = getReviewCard(db, id);
  if (!pool || node?.kind !== 'cloze' || !card) invalid();
  const seen = new Set<string>();
  let previousAt = 0;
  for (const { eventId, at, rating } of facts) {
    if (
      typeof eventId !== 'string' ||
      !eventId.trim() ||
      seen.has(eventId) ||
      !Number.isSafeInteger(at) ||
      at <= 0 ||
      at > 253402207200000 ||
      at < previousAt ||
      ![1, 2, 3, 4].includes(rating)
    )
      invalid();
    previousAt = at;
    seen.add(eventId);
  }

  const reviewDeckId = card.reviewDeckId;
  const scheduler = pool.schedulerForDeck(reviewDeckId);
  const settings = pool.getSettings();
  const profile = pool.resolveDeck(reviewDeckId);
  const algorithmVersion = 'ts-fsrs/6.0.0:' + profile.fsrsVersion;
  const fresh = scheduler.newCard({ now: new Date(facts[0].at) });
  let stateJson = JSON.stringify({ ...fresh, cardId: id });
  let beforeLearningStep = 0;
  for (const fact of facts) {
    const { scheduled, revlog } = calculateSingleGrade({
      node,
      reviewDeckId,
      algorithmVersion,
      stateJson,
      beforeLearningStep,
      rating: fact.rating as 1 | 2 | 3 | 4,
      now: fact.at,
      settings,
      profile,
      scheduler,
      // 同一裁决不受各端当前负载影响。抖动仅依赖卡号、次数和配置。
      reviewIntervalDays: (item, _deck, raw, minimum, maximum, _at, reps) =>
        defaultReviewIntervalDays(item.id, raw, minimum, maximum, reps, settings.reviewFuzz),
    });
    if (!Number.isSafeInteger(scheduled.dueAtMs)) invalid();
    // 本机重算。原评价编号仅写入本地评价账本，不再投递成一条新评分。
    const inserted = insertReviewLog(
      db,
      fact.eventId,
      id,
      fact.at,
      fact.rating,
      algorithmVersion,
      stateJson,
      scheduled.serializedState,
      JSON.stringify({ revlog, settings: profile, deckId: reviewDeckId, clearReplay: true }),
      null,
    );
    if (inserted !== 1) invalid();
    stateJson = scheduled.serializedState;
    beforeLearningStep = scheduled.learningStep;
    if (fact === facts[facts.length - 1]) {
      const updated = updateReviewCard(
        db,
        id,
        stateJson,
        scheduled.nextStage,
        scheduled.dueAtMs,
        scheduled.dayLearning,
        scheduled.learningStep,
        algorithmVersion,
        fact.at,
      );
      if (!updated) invalid();
    }
  }
}
