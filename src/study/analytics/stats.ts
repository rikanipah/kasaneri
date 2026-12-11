/** 查询复习及阅读数量、历史统计、卡片信息与预测。 */
import { t } from '../../core/i18n';
import {
  DEFAULT_REVIEW_DECK_ID,
  isReviewDeckId,
  isSystemFolderId,
  type DailySlots,
  type FolderCounts,
} from '../../core/model';
import { dayStartMs, scheduledIntervalDays } from '../../core/study-day';
import { deckChain } from '../queue';
import {
  inDeck,
  inReviewDeck,
  studyScope,
  readingDue,
  readingEligible,
  readingReleaseAt,
  unlockedFilter,
} from '../store';
import { validRecall } from './optimizer';
import { Rating } from 'ts-fsrs';
import { DeckSchedulerPool, parseReviewCardState } from '../deck-scheduler';
import { profileKey } from '../../folders/decks';
import type { StudyCacheHub } from '../cache-bus';
import {
  queryActiveFolderIds,
  queryCardInfoRows,
  queryReadingCountsByFolder,
  queryReadingStatisticsData,
  queryReviewCountsByDeck,
  queryReviewCountsByFolder,
  queryReviewDeckTotals,
  querySimulationData,
  queryStatisticsSummaryAndForecast,
  type StudyStore,
} from '../store';
import { parseSchedule, studyChangeSession, type Schedule } from '../../sync/op-reducers';
import { computeAnkiStats, studyDayDateKey, type StatsFilter } from './stats-graphs';

type Scheduler = Awaited<ReturnType<typeof DeckSchedulerPool.createScheduler>>;

export interface StatsContext {
  store: StudyStore;
  pool: DeckSchedulerPool;
  cacheHub: StudyCacheHub<unknown>;
  now(): number;
  learnAheadMs(): number;
}

export interface CountsSnapshot {
  value: Record<string, FolderCounts>;
  total: FolderCounts;
  direct: Map<string, DailySlots>;
}

export function computeCounts(context: StatsContext): CountsSnapshot {
  const repository = context.store.repository;
  const profiles = context.pool.getProfiles();
  const now = context.now(),
    horizon = now + context.learnAheadMs();
  const lock = unlockedFilter(context.cacheHub.blockedJson(), 'r.node_id');
  const result: Record<string, FolderCounts> = {},
    direct = new Map<string, DailySlots>();
  const zero = (): FolderCounts => ({ new: 0, learning: 0, review: 0, readingDue: 0, fsrsDue: 0 }),
    total = zero();
  for (const folder of profiles.folders.values()) result[folder.id] = zero();
  for (const fid of queryActiveFolderIds(repository)) {
    if (!result[fid]) result[fid] = zero();
  }

  for (const row of queryReviewCountsByFolder(repository, lock, now, horizon)) {
    if (row.folder_id === null || row.folder_id === undefined) continue;
    const fid = String(row.folder_id);
    const entry = result[fid] || (result[fid] = zero());
    entry.new += Number(row.fresh);
    entry.learning += Number(row.learning);
    entry.review += Number(row.review);
    entry.fsrsDue += Number(row.fsrsDue);
  }

  for (const row of queryReadingCountsByFolder(repository, now)) {
    if (row.folder_id === null || row.folder_id === undefined) continue;
    const fid = String(row.folder_id);
    const entry = result[fid] || (result[fid] = zero());
    entry.readingDue += Number(row.readingDue);
  }

  for (const [fid, count] of Object.entries(result)) {
    if (count.new || count.review || count.readingDue || count.learning || count.fsrsDue) {
      direct.set(fid, { new: count.new, review: count.review, reading: count.readingDue });
      for (const key of Object.keys(total) as Array<keyof FolderCounts>) total[key] += count[key];
    }
  }
  const remaining = new Map([...profiles.folders.keys()].map(id => [id, 0]));
  for (const folder of profiles.folders.values())
    if (folder.parentId && remaining.has(folder.parentId))
      remaining.set(folder.parentId, remaining.get(folder.parentId)! + 1);
  const leaves = [...remaining].filter(([, count]) => count === 0).map(([id]) => id);
  while (leaves.length) {
    const id = leaves.pop()!,
      parent = profiles.folders.get(id)?.parentId;
    if (parent && result[parent]) {
      for (const key of Object.keys(total) as Array<keyof FolderCounts>) result[parent][key] += result[id][key];
      remaining.set(parent, remaining.get(parent)! - 1);
      if (remaining.get(parent) === 0) leaves.push(parent);
    }
  }
  return { value: result, total, direct };
}

export function availableByFolder(
  context: StatsContext,
  slots: Map<string | null, DailySlots>,
  direct: Map<string, DailySlots>,
): Map<string | null, DailySlots> {
  const profiles = context.pool.getProfiles(),
    children = new Map<string | null, string[]>();
  const available = new Map<string | null, DailySlots>();
  const cap = (count: DailySlots, limit: DailySlots): DailySlots => {
    const review = Math.min(count.review, limit.review);
    const maxNew = context.pool.getSettings().newCardsIgnoreReviewLimit
      ? limit.new
      : Math.min(limit.new, Math.max(0, limit.review - review));
    return { new: Math.min(count.new, maxNew), review, reading: Math.min(count.reading, limit.reading) };
  };
  for (const folder of profiles.folders.values()) {
    const parent = folder.parentId && profiles.folders.has(folder.parentId) ? folder.parentId : null;
    const siblings = children.get(parent) || [];
    siblings.push(folder.id);
    children.set(parent, siblings);
  }
  const collect = (id: string | null): DailySlots => {
    const own = id ? direct.get(id) : undefined;
    let fresh = own?.new || 0,
      review = own?.review || 0,
      reading = own?.reading || 0;
    for (const child of children.get(id) || []) {
      const count = collect(child);
      fresh += count.new;
      review += count.review;
      reading += count.reading;
    }
    const count = cap({ new: fresh, review, reading }, slots.get(id)!);
    available.set(id, count);
    return count;
  };
  const applyAncestorLimits = (id: string | null, limit?: DailySlots) => {
    for (const child of children.get(id) || []) {
      const count = available.get(child)!;
      const bounded = limit
        ? {
            new: Math.min(count.new, limit.new),
            review: Math.min(count.review, limit.review),
            reading: Math.min(count.reading, limit.reading),
          }
        : count;
      available.set(child, bounded);
      applyAncestorLimits(child, bounded);
    }
  };
  collect(null);
  applyAncestorLimits(null);
  return available;
}

export function computeReviewDeckCounts(
  context: StatsContext,
  slots: Map<string | null, DailySlots>,
): Record<string, FolderCounts & { total: number }> {
  const profiles = context.pool.getProfiles(),
    repository = context.store.repository,
    now = context.now(),
    horizon = now + context.learnAheadMs();
  const result = Object.fromEntries(
    [...profiles.folders.keys()]
      .filter(isReviewDeckId)
      .map(id => [id, { new: 0, learning: 0, review: 0, readingDue: 0, fsrsDue: 0, total: 0 }]),
  );
  const direct = new Map<string, DailySlots>();

  for (const row of queryReviewDeckTotals(repository)) {
    const id = String(row.deckId),
      cnt = Number(row.total);
    for (const parent of deckChain(profiles, id)) {
      if (result[parent]) result[parent].total += cnt;
    }
  }

  const lock = unlockedFilter(context.cacheHub.blockedJson(), 'r.node_id');
  for (const row of queryReviewCountsByDeck(repository, lock, now, horizon)) {
    const id = String(row.deckId);
    const revSlot = Math.max(0, slots.get(id)?.review ?? Infinity);
    const allowedDayLearning = Math.min(Number(row.dayLearning), revSlot);
    const remainingRevAfterDayLearn = revSlot === Infinity ? Infinity : Math.max(0, revSlot - allowedDayLearning);
    direct.set(id, {
      new: Number(row.fresh),
      review: Math.min(Number(row.review), remainingRevAfterDayLearn),
      reading: 0,
    });
    const learningTotal = Number(row.intradayLearning) + allowedDayLearning;
    for (const parent of deckChain(profiles, id)) {
      if (result[parent]) {
        result[parent].learning += learningTotal;
        result[parent].fsrsDue += Number(row.due);
      }
    }
  }
  const available = availableByFolder(context, slots, direct);
  for (const [id, count] of Object.entries(result)) {
    const limit = available.get(id)!;
    count.new = limit.new;
    count.review = limit.review;
  }
  return result;
}

export function scheduleEventLabel(
  before: Schedule,
  after: Schedule,
  details: { action?: string },
  everReviewed: boolean,
): string {
  if (details?.action === 'tags') {
    if (!!before.hold !== !!after.hold) return after.hold ? t('留存判定') : t('取消留存判定');
    if (!!before.buried !== !!after.buried) return after.buried ? t('搁置') : t('取消搁置');
    return t('状态变更');
  }
  const reviewBefore = Number(before.review?.enabled || 0),
    reviewAfter = Number(after.review?.enabled || 0);
  const readBefore = Number(before.reading.enabled || 0),
    readAfter = Number(after.reading.enabled || 0);
  if (reviewBefore && !reviewAfter && readAfter) return t('待办暂停');

  if (!reviewBefore && reviewAfter) return everReviewed ? t('返回复习') : t('加入复习');
  if (readBefore && !readAfter) return t('暂停待办');
  if (!readBefore && readAfter) return t('恢复待办');
  return t('排程变更');
}

export function cardInfo(context: StatsContext, input: { id: string; offset?: number; horizon?: number }) {
  const repository = context.store.repository;
  const profiles = context.pool.getProfiles();
  const node = repository.getNode(input.id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  const offset = Math.max(0, Math.floor(Number(input.offset) || 0)),
    horizon = Math.max(1, Math.min(36500, Number(input.horizon) || 180));
  const {
    reviewRow: r,
    readingRow: push,
    total,
    everReviewed,
    historyRows,
    aggregate,
    totalSeconds,
    tags,
    timestamps,
  } = queryCardInfoRows(repository, node.id, studyChangeSession, offset);
  const now = context.now();
  const reviewDeckId = node.kind === 'cloze' ? String(r?.review_deck_id ?? DEFAULT_REVIEW_DECK_ID) : null;
  const profile = profiles.resolve(reviewDeckId ?? node.folderId);
  const reviewDeckPath =
    reviewDeckId && profiles.folders.has(reviewDeckId) ? profiles.configuration(reviewDeckId).path : null;

  const history = historyRows.map(row => {
    if (String(row.source) === 'event') {
      let label = t('排程变更');
      try {
        label = scheduleEventLabel(
          parseSchedule(String(row.before_state)),
          parseSchedule(String(row.after_state)),
          JSON.parse(String(row.details || '{}')),
          everReviewed,
        );
      } catch {}
      return {
        id: String(row.id),
        at: Number(row.at),
        kind: 'event' as const,
        label,
        rating: null,
        intervalDays: null,
        type: null,
        stability: null,
        difficulty: null,
        elapsedDays: null,
        seconds: null,
        undone: !!row.undone_at,
      };
    }
    const details = JSON.parse(String(row.details)),
      after = JSON.parse(String(row.after_state)),
      before = JSON.parse(String(row.before_state));
    const original = details.anki,
      ivl = original?.ivl;
    return {
      id: String(row.id),
      at: Number(row.at),
      kind: 'review' as const,
      label: null,
      rating: Number(row.rating),
      intervalDays: original
        ? ivl < 0
          ? -ivl / 86400
          : ivl
        : (after?.finalIntervalDays ?? after?.scheduledDays ?? null),

      type:
        typeof before?.state === 'number' ? before.state : typeof original?.type === 'number' ? original.type : null,
      stability: after?.stability ?? null,
      difficulty: after?.difficulty ?? null,
      elapsedDays:
        after?.lastReviewAt && before?.lastReviewAt
          ? (new Date(after.lastReviewAt).getTime() - new Date(before.lastReviewAt).getTime()) / 86400000
          : null,
      seconds: original
        ? Number(original.time || 0) / 1000
        : details.durationMs === undefined
          ? null
          : details.durationMs / 1000,
      undone: !!row.undone_at,
    };
  });
  const state = r ? JSON.parse(String(r.state)) : null,
    curve: Array<{ days: number; probability: number }> = [];
  let retrievability: number | null = null;
  if (r && state?.lastReviewAt && state.stability > 0) {
    const scheduler = context.pool.schedulerForDeck(reviewDeckId),
      card = parseReviewCardState(String(r.algorithm_version), String(r.state));
    for (let i = 0; i <= 80; i++) {
      const days = (horizon * i) / 80,
        at = new Date(now + days * 86400000),
        elapsed = Math.max(0, scheduler.chrono.difference(card.lastReviewAt!, at));
      const probability = Math.max(0, Math.min(1, scheduler.model.forgettingCurve(card, elapsed)));
      curve.push({ days, probability });
    }
    retrievability = curve[0].probability;
  }

  const liveCount = Number(aggregate.live || 0);
  const intervalDays =
    r && state?.lastReviewAt
      ? scheduledIntervalDays(state, Number(r.due_at), context.pool.getSettings().dayStartHour)
      : null;
  const elapsedDays = state?.lastReviewAt ? (now - new Date(state.lastReviewAt).getTime()) / 86400000 : null;
  return {
    id: node.id,
    title: node.title,
    kind: node.kind,
    path: repository
      .path(node.id)
      .map(n => n.title)
      .join(' / '),
    reviewDeckPath,
    prerequisites: context.cacheHub.prerequisites(node.id),
    tags,
    leechCount: context.store.countActiveLapses(node.id),
    settings: profile,
    reviewEnabled: node.kind === 'cloze' && !!r?.enabled,
    pushEnabled: !!push?.enabled,
    dueAt: r?.due_at ?? null,
    pushDueAt: push?.due_at ?? null,

    priority: node.priority ?? null,
    pushReps: push?.reps ?? null,
    pushIntervalMs: push?.interval_ms ?? null,
    pushLastReadAt: push?.last_read_at ?? null,
    state,
    createdAt: timestamps.createdAt,
    updatedAt: timestamps.updatedAt,
    reviewCount: liveCount,
    firstReviewAt: aggregate.firstReview ? Number(aggregate.firstReview) : null,
    latestReviewAt: aggregate.lastReview ? Number(aggregate.lastReview) : null,
    intervalDays,
    elapsedDays,
    totalSeconds,
    averageSeconds: liveCount && totalSeconds !== null ? totalSeconds / liveCount : null,
    retrievability,
    curve,
    horizon,
    history,
    total,
    offset,
  };
}

export interface StatisticsInput {
  folderId?: string;
  days?: number;
  span?: 'year' | 'all';
  query?: string;
  filter?: StatsFilter;
}

export function statistics(context: StatsContext, input: StatisticsInput = {}) {
  const repository = context.store.repository;
  if (input.query && input.query.trim()) repository.flushFtsDirty();
  const now = context.now(),
    days = Math.max(7, Math.min(366, Math.floor(Number(input.days) || 30))),
    start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  const from = start.getTime(),
    args: Array<string | number | null> = [],
    where = ['n.deleted_at IS NULL', "n.kind!='folder'"];
  const isGlobal = !input.folderId && !input.filter?.where;
  if (input.folderId) {
    if (isReviewDeckId(input.folderId)) where.push("n.kind='cloze'", inReviewDeck);
    else where.push(inDeck);
    args.push(input.folderId);
  }
  if (input.filter?.where) {
    where.push(`(${input.filter.where})`);
    args.push(...input.filter.args);
  }
  const scope = where.join(' AND ');
  const { summary, forecast, addedRows } = queryStatisticsSummaryAndForecast(repository, scope, args, now, from);
  const { extra, ...anki } = computeAnkiStats(context, scope, args, input.span === 'all' ? 'all' : 'year', {
    fromMs: from,
    isGlobal,
  });
  return {
    title: input.folderId ? context.pool.getProfiles().configuration(input.folderId).path : t('全部牌组'),
    folderId: input.folderId ?? null,
    query: input.query ?? '',
    days,
    summary,
    daily: extra.daily,
    ratings: extra.ratings,
    forecast,
    today: extra.today,
    intervalBuckets: extra.intervalBuckets,
    stabilityBuckets: extra.stabilityBuckets,
    difficultyBuckets: extra.difficultyBuckets,
    buttons: extra.buttons,
    hourly: extra.hourly,
    added: addedRows,
    studiedDays: extra.studiedDays,
    ...anki,
  };
}

export function readingStatistics(context: StatsContext, input: StatisticsInput = {}) {
  const repository = context.store.repository;
  const profiles = context.pool.getProfiles();
  if (input.query && input.query.trim()) repository.flushFtsDirty();
  const now = context.now(),
    hour = context.pool.getSettings().dayStartHour;
  const span = input.span === 'all' ? 'all' : 'year';
  const days = Math.max(7, Math.min(366, Math.floor(Number(input.days) || 30))),
    start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  const from = span === 'all' ? 0 : start.getTime(),
    args: Array<string | number | null> = [],
    where = ['n.deleted_at IS NULL', "n.kind!='folder'"];
  if (input.folderId) {
    if (isReviewDeckId(input.folderId)) where.push("n.kind='cloze'", inReviewDeck);
    else where.push(inDeck);
    args.push(input.folderId);
  }
  if (input.filter?.where) {
    where.push(`(${input.filter.where})`);
    args.push(...input.filter.args);
  }
  const scope = where.join(' AND ');
  const { summary, actions, daily, forecast, allReadBuckets } = queryReadingStatisticsData(repository, {
    scope,
    args,
    now,
    from,
    readingEligible,
    readingDue,
    readingReleaseAt,
  });
  const calendar: Record<string, number> = {};
  const todayStart = dayStartMs(now, hour);
  const todayDetail = { actionCount: 0, readCount: 0, laterCount: 0, soonCount: 0, doneCount: 0 };
  for (const row of allReadBuckets) {
    const at = Number(row.bucket) * 900000;
    const cnt = Number(row.cnt);
    const key = studyDayDateKey(at, hour);
    calendar[key] = (calendar[key] || 0) + cnt;
    if (at >= todayStart) {
      todayDetail.actionCount += cnt;
      if (row.action === 'read') todayDetail.readCount += cnt;
      else if (row.action === 'later') todayDetail.laterCount += cnt;
      else if (row.action === 'soon') todayDetail.soonCount += cnt;
      else if (row.action === 'dismiss') todayDetail.doneCount += cnt;
    }
  }
  const folders = [...profiles.folders.keys()]
    .filter(id => !isReviewDeckId(id) && !isSystemFolderId(id))
    .map(id => ({ id, path: profiles.configuration(id).path }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));
  const studiedDays = new Set(daily.map(row => String(row.day))).size;
  const countOf = (action: string) => Number(actions.find(row => row.action === action)?.count || 0);
  return {
    title: input.folderId ? profiles.configuration(input.folderId).path : t('全部目录'),
    folderId: input.folderId ?? null,
    query: input.query ?? '',
    span,
    days,
    summary,
    actions,
    daily,
    forecast,
    studiedDays,
    read: countOf('read'),
    later: countOf('later'),
    soon: countOf('soon'),
    done: countOf('dismiss'),
    calendar,
    todayDetail,
    folders,
  };
}

export async function simulateWorkload(context: StatsContext, folderId: string | null) {
  const scope = studyScope('cards', folderId),
    now = context.now(),
    day = 86400000,
    days = 30;
  const lock = unlockedFilter(context.cacheHub.blockedJson());
  const { rows, history } = querySimulationData(context.store.repository, lock, scope, validRecall);
  const profiles = context.pool.getProfiles();
  const countsByFolder = new Map<string, number[]>(),
    overall = [0, 0, 0, 0];
  for (const row of history) {
    const id = String(row.review_deck_id),
      index = Number(row.rating) - 1,
      count = Number(row.count);
    const counts = countsByFolder.get(id) ?? [0, 0, 0, 0];
    counts[index] += count;
    overall[index] += count;
    countsByFolder.set(id, counts);
  }
  const total = (counts: number[]) => counts.reduce((sum, count) => sum + count, 0);
  const historyCount = total(overall);
  const results = [];
  for (const retention of [0.85, 0.9, 0.95]) {
    const schedulers = new Map<string, Scheduler>(),
      counts = Array<number>(days).fill(0);
    let processed = 0;
    for (const row of rows) {
      if (++processed % 256 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      const deckId = String(row.review_deck_id),
        profile = profiles.resolve(deckId),
        key = profileKey(profile);
      let scheduler = schedulers.get(key);
      if (!scheduler) {
        scheduler = await DeckSchedulerPool.createScheduler({
          ...profile,
          desiredRetention: retention,
          enableShortTerm: false,
        });
        schedulers.set(key, scheduler);
      }
      let card = parseReviewCardState(String(row.algorithm_version), String(row.state)),
        at = Math.max(now, Number(row.due_at));
      const local = countsByFolder.get(deckId);
      const ratings = local && total(local) >= 50 ? local : overall;
      const ratingCount = total(ratings);

      let seed = 2166136261;
      for (const char of String(row.id)) seed = Math.imul(seed ^ char.charCodeAt(0), 16777619);
      while (at < now + days * day) {
        counts[Math.floor((at - now) / day)]++;
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const pick = (seed / 4294967296) * ratingCount;
        const grade = !ratingCount
          ? Rating.Good
          : pick < ratings[0]
            ? Rating.Again
            : pick < ratings[0] + ratings[1]
              ? Rating.Hard
              : pick < ratingCount - ratings[3]
                ? Rating.Good
                : Rating.Easy;
        const next = scheduler.review({ card, grade, now: new Date(at) }).card;
        card = parseReviewCardState(String(row.algorithm_version), JSON.stringify(next));
        at = Math.max(at + day, card.dueAt.getTime());
      }
    }
    results.push({ retention, total: counts.reduce((sum, count) => sum + count, 0), peak: Math.max(...counts) });
  }
  return { days, cards: rows.length, historyCount, results };
}
