/** 实验性只读工作量估算。各档共享初始快照和评分随机数，不共用推演中的排程或负载。 */
import {
  knownReviewAlgorithm,
  learnedDates,
  memoryTime,
  missingFastTrack,
  validLearnedMemory,
} from '../../core/memory-gap';
import { isCompatibleFsrsPair, type ReviewSettings } from '../../core/settings';
import { dayStartMs, offsetStudyDayStart, studyDayInterval } from '../../core/study-day';
import { profileKey } from '../../folders/decks';
import {
  calculateSingleGrade,
  constrainedFuzzBounds,
  DeckSchedulerPool,
  LoadBalancer,
  type FsrsScheduler,
} from '../deck-scheduler';
import {
  queryBatchLoadCounts,
  queryBatchRelated,
  querySimulationData,
  studyScope,
  unlockedFilter,
  validRecall,
  verifiedReviewIds,
  type SimulationCardRow,
} from '../store';
import type { StatsContext } from './stats';

const days = 30;
const targets = [0.85, 0.9, 0.95];
const blank = () => Array<number>(days).fill(0);
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const skips = () => ({ historyGap: 0, missingFast: 0, invalidState: 0, modelError: 0 });
type Version = ReviewSettings['fsrsVersion'];
type Card = {
  row: SimulationCardRow;
  profile: ReviewSettings;
  ratings: number[];
  source: 'deck' | 'model' | 'good';
  key: string;
  // 不计短期重复，30 学习日每档各需一个位图。
  visits: number[];
};

function unavailable(
  row: SimulationCardRow,
  profile: ReviewSettings,
  verified: Set<string>,
): keyof ReturnType<typeof skips> | null {
  const { fsrsVersion, fsrsWeights } = profile;
  if (
    !Number.isSafeInteger(profile.maximumInterval) ||
    profile.maximumInterval < 1 ||
    !Array.isArray(fsrsWeights) ||
    !fsrsWeights.every(Number.isFinite) ||
    !isCompatibleFsrsPair(fsrsVersion, fsrsWeights) ||
    !['FSRS-6', 'FSRS-7'].includes(fsrsVersion)
  )
    return 'modelError';
  try {
    const value = JSON.parse(row.state);
    if (
      !knownReviewAlgorithm(row.algorithm_version) ||
      !Number.isFinite(memoryTime(row.due_at)) ||
      !Number.isFinite(memoryTime(value.dueAt)) ||
      value.state !== row.stage ||
      !Number.isSafeInteger(value.reps) ||
      value.reps < 0
    )
      return 'invalidState';
    if (row.stage === 0) return value.reps === 0 && value.lastReviewAt == null ? null : 'invalidState';
    if (!value.reps || !learnedDates(value) || !validLearnedMemory(value)) return 'invalidState';
    // 先看原始字段，不能用适配器兼容旧卡时填入的慢轨冒充快轨。
    if (missingFastTrack(row.algorithm_version, fsrsVersion, value.stabilityFast)) return 'missingFast';
    if (fsrsVersion === 'FSRS-6' && !verified.has(row.id)) return 'historyGap';
    return null;
  } catch {
    return 'invalidState';
  }
}

function sample(seed: number, ratings: number[]): 1 | 2 | 3 | 4 {
  const count = sum(ratings);
  if (!count) return 3;
  const pick = (seed / 4294967296) * count;
  return pick < ratings[0] ? 1 : pick < ratings[0] + ratings[1] ? 2 : pick < count - ratings[3] ? 3 : 4;
}

function summarize(daily: number[][], simulated: number) {
  return simulated
    ? daily.map((values, i) => ({
        retention: targets[i],
        total: sum(values),
        peak: Math.max(...values),
        daily: values,
      }))
    : [];
}

export async function simulateWorkload(context: StatsContext, folderId: string | null) {
  const db = context.store.repository;
  const profiles = context.pool.getProfiles();
  const settings = context.pool.getSettings();
  const { dayStartHour } = settings;
  const now = context.now();
  const lock = unlockedFilter(context.cacheHub.blockedJson());
  const { rows, history } = querySimulationData(db, lock, studyScope('cards', folderId), validRecall);
  const byDeck = new Map<string, number[]>();
  const byVersion = new Map<Version, number[]>();
  for (const row of history) {
    const deck = row.review_deck_id;
    const version = profiles.resolve(deck).fsrsVersion;
    const local = byDeck.get(deck) ?? [0, 0, 0, 0];
    const group = byVersion.get(version) ?? [0, 0, 0, 0];
    local[row.rating - 1] += row.count;
    group[row.rating - 1] += row.count;
    byDeck.set(deck, local);
    byVersion.set(version, group);
  }

  const cards: Card[] = [];
  const end = offsetStudyDayStart(now, dayStartHour, days);
  const keys = new Map<string | null, string>();
  const keyFor = (deck: string | null) => {
    let key = keys.get(deck);
    if (!key) keys.set(deck, (key = profileKey(profiles.resolve(deck))));
    return key;
  };
  const all = targets.map(blank);
  const skipped = skips();
  const models = (['FSRS-6', 'FSRS-7'] as const).map(version => ({
    version,
    cards: 0,
    simulated: 0,
    skipped: skips(),
    historyCount: sum(byVersion.get(version) ?? []),
    sampling: { deck: 0, model: 0, good: 0 },
    daily: targets.map(blank),
  }));
  const groupFor = (version: Version) => models[version === 'FSRS-6' ? 0 : 1];
  rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (let i = 0; i < rows.length; i += 256) {
    const page = rows.slice(i, i + 256);
    const verified = verifiedReviewIds(
      db,
      page.filter(row => row.stage !== 0 && profiles.resolve(row.review_deck_id).fsrsVersion === 'FSRS-6'),
    );
    for (const row of page) {
      const profile = profiles.resolve(row.review_deck_id);
      const group = groupFor(profile.fsrsVersion);
      group.cards++;
      const reason = unavailable(row, profile, verified);
      if (reason) {
        group.skipped[reason]++;
        skipped[reason]++;
        continue;
      }
      const local = byDeck.get(row.review_deck_id) ?? [];
      const source = sum(local) >= 50 ? 'deck' : group.historyCount ? 'model' : 'good';
      const ratings = source === 'deck' ? local : (byVersion.get(profile.fsrsVersion) ?? []);
      if (row.due_at >= end) {
        // 仍是有效卡，但整个观察期内不评分，故无需装载其关联或后续调度器。
        group.simulated++;
        group.sampling[source]++;
      } else {
        cards.push({ row, profile, source, ratings, key: keyFor(row.review_deck_id), visits: targets.map(() => 0) });
      }
    }
  }

  // 独立调度器和内存负载，不污染真实评分的缓存。
  const balancer = new LoadBalancer(
    db,
    () => settings,
    keyFor,
    deck => profiles.resolve(deck).easyDays,
  );
  const pressure = new Map<string, Map<number, number>>();
  function add(loads: typeof pressure, key: string, at: number, count: number) {
    const bucket = loads.get(key) ?? new Map<number, number>();
    const day = dayStartMs(at, dayStartHour);
    bucket.set(day, (bucket.get(day) ?? 0) + count);
    loads.set(key, bucket);
  }
  const related = queryBatchRelated(db, settings.loadBalance ? cards.map(c => c.row.id) : []);
  // Worker 串行执行。相交日期只读一次外部负载，三档分别叠加各自已模拟的落日。
  const loaded = new Set<number>();
  function loadWindow(loads: typeof pressure, day: number, interval: number, min: number, max: number) {
    const [low, high] = constrainedFuzzBounds(interval, min, max);
    if (low === high) return;
    const ranges = [];
    for (let i = day + low; i <= day + high; ) {
      if (loaded.has(i)) {
        i++;
        continue;
      }
      const start = i;
      while (i <= day + high && !loaded.has(i)) loaded.add(i++);
      ranges.push({
        from: offsetStudyDayStart(now, dayStartHour, start),
        to: offsetStudyDayStart(now, dayStartHour, i),
      });
    }
    if (!ranges.length) return;
    for (const item of queryBatchLoadCounts(db, ranges)) {
      const key = keyFor(item.deckId);
      add(pressure, key, item.dueAt, item.count);
      add(loads, key, item.dueAt, item.count);
    }
  }

  const failed = new Set<string>();
  for (let scenario = 0; scenario < targets.length; scenario++) {
    const loads = structuredClone(pressure);
    const planned = new Map<string, number>();
    const pending = new Set<string>();
    const schedulers = new Map<string, FsrsScheduler | null>();
    const queue = Array.from(
      { length: days },
      () =>
        [] as {
          card: Card;
          at: number;
          state: string;
          seed: number;
        }[],
    );
    for (const card of cards) {
      let seed = 2166136261;
      for (const char of card.row.id) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
      const at = Math.max(now, card.row.due_at);
      queue[studyDayInterval(now, at, dayStartHour)]?.push({ card, at, state: card.row.state, seed });
    }
    let processed = 0;
    for (const [day, events] of queue.entries()) {
      for (const { card, at, state, seed } of events) {
        if (++processed % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
        const { row, profile, key, ratings } = card;
        if (failed.has(row.id)) continue;
        const nextSeed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const effective = { ...profile, desiredRetention: targets[scenario], enableShortTerm: false };
        let readingLoad = false;
        try {
          if (!schedulers.has(key)) {
            schedulers.set(key, null);
            const instance = await DeckSchedulerPool.createScheduler(effective);
            const weights = Array.from(instance.model.config.weights);
            if (weights.length && isCompatibleFsrsPair(profile.fsrsVersion, weights) && weights.every(Number.isFinite))
              schedulers.set(key, instance);
          }
          const scheduler = schedulers.get(key);
          if (!scheduler) throw Error();
          const { scheduled } = calculateSingleGrade({
            node: { id: row.id },
            reviewDeckId: row.review_deck_id,
            algorithmVersion: row.algorithm_version,
            stateJson: state,
            beforeLearningStep: 0,
            rating: sample(nextSeed, ratings),
            now: at,
            settings,
            profile: effective,
            scheduler,
            reviewIntervalDays: (node, deck, algorithmIntervalDays, minimumDays, maximumDays, baseNow, reps) => {
              if (settings.loadBalance) {
                readingLoad = true;
                loadWindow(loads, day, algorithmIntervalDays, minimumDays, maximumDays);
                readingLoad = false;
              }
              return balancer.resolveReviewInterval(node.id, deck, {
                algorithmIntervalDays,
                minimumDays,
                maximumDays,
                baseNow,
                currentNow: at,
                reps,
                batch: { pending, loads, planned, related: related.get(node.id) ?? [] },
              }).actualIntervalDays;
            },
          });
          // 某些模型即使关闭短步也会返回日内学习状态。保留原生记忆，只把下次模拟评价延至次日。
          const shortStep = scheduled.nextStage === 1 || scheduled.nextStage === 3;
          const next = shortStep
            ? Math.max(scheduled.dueAtMs, offsetStudyDayStart(at, dayStartHour, 1))
            : scheduled.dueAtMs;
          const nextDay = studyDayInterval(now, next, dayStartHour);
          const result = JSON.parse(scheduled.serializedState);
          if (
            !Number.isInteger(nextDay) ||
            nextDay <= day ||
            !validLearnedMemory(result) ||
            missingFastTrack(null, profile.fsrsVersion, result.stabilityFast)
          )
            throw Error();
          if (settings.loadBalance && !shortStep) {
            add(loads, key, next, 1);
            planned.set(row.id, next);
          }
          card.visits[scenario] |= 1 << day;
          queue[nextDay]?.push({ card, at: next, state: scheduled.serializedState, seed: nextSeed });
        } catch (error) {
          // 负载查询失败时整次估算不可用，不能将未读日期作为空载继续计算。
          if (readingLoad) throw error;
          failed.add(row.id);
        }
      }
      events.length = 0;
    }
  }
  for (const { row, profile, source, visits } of cards) {
    const group = groupFor(profile.fsrsVersion);
    if (failed.has(row.id)) {
      group.skipped.modelError++;
      skipped.modelError++;
    } else {
      group.simulated++;
      group.sampling[source]++;
      visits.forEach((mask, i) => {
        for (let day = 0; day < days; day++) if (mask & (1 << day)) group.daily[i][day]++;
      });
    }
  }
  const simulated = models.reduce((count, group) => count + group.simulated, 0);
  for (const group of models) {
    group.daily.forEach((values, i) => values.forEach((value, day) => (all[i][day] += value)));
  }
  return {
    days,
    dayStartHour,
    cards: rows.length,
    simulated,
    skipped,
    historyCount: sum(history.map(row => row.count)),
    results: summarize(all, simulated),
    models: models
      .filter(group => group.cards)
      .map(({ daily, ...group }) => ({
        ...group,
        results: summarize(daily, group.simulated),
      })),
  };
}
