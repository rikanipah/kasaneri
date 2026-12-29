/** 查询复习及阅读数量、历史统计、卡片信息与预测。 */
import {
  knownReviewAlgorithm,
  learnedDates,
  memoryTime,
  missingFastTrack,
  validLearnedMemory,
} from '../../core/memory-gap';
import { t } from '../../core/i18n';
import {
  DEFAULT_REVIEW_DECK_ID,
  isReviewDeckId,
  type CardInfoInput,
  type DailySlots,
  type FolderCounts,
} from '../../core/model';
import { scheduledIntervalDays } from '../../core/study-day';
import { simulateReviews, previewDecay } from './stats-simulation';
import { replayCardHistory } from './card-replay';
import { deckChain } from '../queue';
import { unlockedFilter } from '../store';
import { DeckSchedulerPool, parseReviewCardState } from '../deck-scheduler';
import type { StudyCacheHub } from '../cache-bus';
import {
  queryActiveFolderIds,
  verifiedReviewIds,
  queryCardCurvePage,
  queryCardInfoRows,
  queryReadingCountsByFolder,
  queryReviewCountsByDeck,
  queryReviewCountsByFolder,
  queryReviewDeckTotals,
  type StatisticsReader,
  type StudyStore,
} from '../store';
import { parseSchedule, studyChangeSession, type Schedule } from '../../sync/op-reducers';

export interface StatsContext {
  readonly store: Pick<StudyStore, 'getReviewDeckId' | 'countActiveLapses'> & {
    readonly repository: StatisticsReader &
      Pick<StudyStore['repository'], 'getNode' | 'path'> & {
        readonly reading: Pick<StudyStore['repository']['reading'], 'laterCount'>;
      };
  };
  readonly pool: Pick<DeckSchedulerPool, 'getProfiles' | 'getSettings' | 'schedulerForDeck' | 'resolveDeck'>;
  readonly cacheHub: Pick<StudyCacheHub<unknown>, 'prerequisites' | 'blockedJson'>;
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
  details: { action?: string; operation?: unknown; reset?: unknown },
  everReviewed: boolean,
): string {
  if (details?.operation === 'reset-todo') return t('重置卡片待办数据');
  if (!!before.hold !== !!after.hold) return after.hold ? t('留存判断') : t('取消留存判断');
  if (!!before.buried !== !!after.buried) return after.buried ? t('搁置') : t('取消搁置');
  if (details?.action === 'tags') {
    return t('状态变更');
  }
  if (details?.operation === 'reset-review-data' || details?.operation === 'reset-review') return t('重置卡片复习数据');
  if (details?.operation === 'clear-algorithm-data') return t('归零卡片所有算法历史');
  const reviewBefore = Number(before.review?.enabled || 0),
    reviewAfter = Number(after.review?.enabled || 0);
  const readBefore = Number(before.reading.enabled || 0),
    readAfter = Number(after.reading.enabled || 0);
  if (reviewBefore && !reviewAfter && readAfter) return t('待办暂停');

  if (!reviewBefore && reviewAfter) {
    if (details?.operation === 'enroll-review' && details.reset) return t('加入复习');
    return everReviewed ? t('返回复习') : t('加入复习');
  }
  if (readBefore && !readAfter) return t('暂停待办');
  if (!readBefore && readAfter) return t('恢复待办');
  return t('排程变更');
}

/** 单条旧记录损坏时，仍允许查看卡片和其余历史。 */
function readInfoObject(raw: unknown) {
  try {
    const value = JSON.parse(String(raw));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

export function cardInfo(context: StatsContext, input: CardInfoInput) {
  const repository = context.store.repository;
  const profiles = context.pool.getProfiles();
  const node = repository.getNode(input.id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  const offset = Math.max(0, Math.floor(Number(input.offset) || 0)),
    horizon = Math.max(1, Math.min(36500, Number(input.horizon) || 180));
  const now = context.now();
  const curvePage = (deckId: string | null) => {
    const { rows, curveCursor } = queryCardCurvePage(repository, node.id, input.curveCursor);
    return { curveHistory: replayCardHistory({ ...context, now: () => now }, node.id, rows, deckId), curveCursor };
  };
  // 只续取曲线时不重新统计卡片，也不拉取混合账本。
  if (input.curveCursor != null) {
    return curvePage(node.kind === 'cloze' ? context.store.getReviewDeckId(node.id) : null);
  }
  const {
    reviewRow: r,
    readingRow: push,
    total,
    historyRows,
    aggregate,
    totalSeconds,
    timedReviews,
    tags,
    timestamps,
  } = queryCardInfoRows(repository, node.id, studyChangeSession, offset, input.category);
  const reviewDeckId = node.kind === 'cloze' ? String(r?.review_deck_id ?? DEFAULT_REVIEW_DECK_ID) : null;
  const profile = profiles.resolve(reviewDeckId ?? node.folderId);
  const reviewDeckPath =
    reviewDeckId && profiles.folders.has(reviewDeckId) ? profiles.configuration(reviewDeckId).path : null;

  const history = historyRows.map(row => {
    const source = String(row.source);
    const meta = { category: row.category, groupId: row.groupId };
    if (source === 'todo' || source === 'clear' || source === 'local' || source === 'leech') {
      const action = String(row.details || '');
      const label =
        source === 'leech'
          ? t('难记卡待办暂停')
          : source === 'local'
            ? action === 'excerpt'
              ? t('制卡后待评价')
              : t('修改优先度')
            : source === 'clear'
              ? t('归零卡片所有算法历史')
              : action === 'read'
                ? t('读完')
                : action === 'later'
                  ? t('稍后')
                  : action === 'dismiss'
                    ? t('完成')
                    : t('待办记录');
      return {
        ...meta,
        id: String(row.id),
        at: Number(row.at),
        kind: source === 'local' || source === 'leech' ? 'event' : source,
        label,
        rating: null,
        intervalDays: null,
        type: null,
        stability: null,
        difficulty: null,
        elapsedDays: null,
        seconds: null,
        undone: row.undone_at != null,
      };
    }
    if (source === 'event') {
      let label = t('排程变更');
      try {
        label = scheduleEventLabel(
          parseSchedule(String(row.before_state)),
          parseSchedule(String(row.after_state)),
          JSON.parse(String(row.details || '{}')),
          Number(readInfoObject(readInfoObject(row.before_state)?.review?.state)?.reps ?? 0) > 0,
        );
      } catch {}
      return {
        ...meta,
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
        undone: row.undone_at != null,
      };
    }
    const details = readInfoObject(row.details) ?? {},
      after = readInfoObject(row.after_state),
      before = readInfoObject(row.before_state);
    const previousAt = memoryTime(before?.lastReviewAt),
      nextAt = memoryTime(after?.lastReviewAt);
    const original = details.anki,
      ivl = original?.ivl;
    return {
      ...meta,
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
      elapsedDays: Number.isFinite(previousAt) && Number.isFinite(nextAt) ? (nextAt - previousAt) / 86400000 : null,
      seconds: original
        ? Number(original.time || 0) / 1000
        : details.durationMs === undefined
          ? null
          : details.durationMs / 1000,
      undone: row.undone_at != null,
    };
  });
  const rawState = r ? readInfoObject(r.state) : null;
  const learned = !!(
    rawState?.lastReviewAt ||
    (typeof rawState?.reps === 'number' && rawState.reps > 0) ||
    Number(r?.stage) > 0
  );
  const invalidState =
    r &&
    (!rawState ||
      (learned &&
        (!knownReviewAlgorithm(r.algorithm_version) ||
          rawState.state !== r.stage ||
          !validLearnedMemory(rawState) ||
          !learnedDates(rawState))));
  const state = invalidState ? null : rawState,
    curve: Array<{ days: number; probability: number }> = [];
  let curvePreview: typeof curve = [];
  let retrievability: number | null = null;
  const memoryGap = invalidState
    ? 'history-gap'
    : r && learned && missingFastTrack(r.algorithm_version, profile.fsrsVersion, state?.stabilityFast)
      ? 'missing-fast'
      : learned &&
          profile.fsrsVersion === 'FSRS-6' &&
          r &&
          !verifiedReviewIds(repository, [{ id: node.id, state: r.state, stage: r.stage }]).has(node.id)
        ? 'history-gap'
        : null;
  if (r && memoryGap !== 'missing-fast' && state?.lastReviewAt && state.stability > 0) {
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
    if (!offset && card.lastReviewAt) {
      const elapsed = (now - card.lastReviewAt.getTime()) / 86400000;
      const interval = (Number(r.due_at) - card.lastReviewAt.getTime()) / 86400000;
      curvePreview = previewDecay(interval, elapsed, d => scheduler.model.forgettingCurve(card, d));
    }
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
    laterCount: tags.includes('later') ? context.store.repository.reading.laterCount(node.id) : 0,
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
    averageSeconds: timedReviews && totalSeconds !== null ? totalSeconds / timedReviews : null,
    memoryGap,
    retrievability,
    simulation:
      !offset && reviewDeckId ? simulateReviews(context.pool.schedulerForDeck(reviewDeckId).model) : undefined,
    curvePreview,
    forecastAt: now,
    curve,
    ...(offset ? { curveHistory: [], curveCursor: null } : curvePage(reviewDeckId)),
    horizon,
    history,
    total,
    offset,
  };
}

export { readingStatistics, simulateWorkload, statistics, type StatisticsInput } from './stats-reports';
