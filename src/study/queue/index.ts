/** 收集 FSRS 复习候选卡，应用额度、分组、排序与队列混排。 */
import { assembleReviewPriorityQueue } from '../../core/priority-queue';
import { isReviewDeckId } from '../../core/model';
import type { ExtendedSchedulerCard } from '../deck-scheduler';
import { dailySlots, type QuotaContext, quotaChain } from './quota';
import type { ReviewSettings, StudySettings } from '../../core/settings';
import type { DailySlots, FolderInfo } from '../../core/model';
import { scheduledIntervalDays } from '../../core/study-day';
import {
  relativeOverdueRate,
  reviewStateInterval,
  type ReviewIntervalStateLike,
  type ThreeLayerInterval,
} from '../../core/study-interval';
import {
  deckScopeOn,
  iterateReviewStageCandidates,
  listRequiredPrerequisitePairs,
  queryQueueCountsByDeck,
  queryReviewCandidateDetails,
  type QueueCandidateRow,
  type QueueReader,
  reviewDeckScope,
  unlockedFilter,
} from '../store';

export {
  cardStudyScope,
  deckScope,
  deckScopeOn,
  inDeck,
  inDeckOn,
  inReviewDeck,
  readingDue,
  readingEligible,
  readingReleaseAt,
  reviewDeckScope,
  studyScope,
  unlocked,
  unlockedFilter,
} from '../store';
export {
  dailySlots,
  deckChain,
  hasDailyQuota,
  quotaChain,
  scheduledIntervalDays,
  type DailySlots,
  type QuotaContext,
} from './quota';

type Row = QueueCandidateRow;

/** 同日先修子卡优先于直接先修父卡：在保持原有排序稳定的前提下把 prerequisite 调到 dependent 之前。 */
function prioritizePrerequisites(repository: QueueContext['repository'], ids: string[]): string[] {
  if (ids.length < 2) return ids;
  const present = new Set(ids);
  const edges = listRequiredPrerequisitePairs(repository);
  const indegree = new Map<string, number>(ids.map(id => [id, 0]));
  const dependents = new Map<string, string[]>();
  let constrained = false;
  for (const edge of edges) {
    const { child, parent } = edge;
    if (child === parent || !present.has(child) || !present.has(parent)) continue;
    const list = dependents.get(child) ?? [];
    list.push(parent);
    dependents.set(child, list);
    indegree.set(parent, (indegree.get(parent) ?? 0) + 1);
    constrained = true;
  }
  if (!constrained) return ids;
  const remaining = new Set(ids);
  const ordered: string[] = [];
  while (remaining.size) {
    let chosen: string | null = null;
    for (const id of ids)
      if (remaining.has(id) && indegree.get(id) === 0) {
        chosen = id;
        break;
      }
    if (chosen === null) {
      for (const id of ids) if (remaining.has(id)) ordered.push(id);
      break;
    }
    remaining.delete(chosen);
    ordered.push(chosen);
    for (const parent of dependents.get(chosen) ?? []) indegree.set(parent, (indegree.get(parent) ?? 1) - 1);
  }
  return ordered;
}

interface CandidateContext extends QuotaContext {
  readonly repository: QueueReader;
  readonly blockedJson: () => string;
}

interface QueueOrderContext {
  readonly settings: Readonly<
    Pick<
      StudySettings,
      | 'dayStartHour'
      | 'directoryDispersion'
      | 'newCardGatherOrder'
      | 'newOrder'
      | 'reviewOrder'
      | 'interdayLearningMix'
      | 'newReviewOrder'
    >
  >;
  readonly profiles: {
    readonly folders: ReadonlyMap<string, Readonly<Pick<FolderInfo, 'parentId' | 'title'>>>;
    readonly resolve: (id: string) => Readonly<Pick<ReviewSettings, 'maximumInterval'>>;
  };
  readonly card: (row: Readonly<Pick<Row, 'algorithm_version' | 'state'>>) => Readonly<ExtendedSchedulerCard>;

  readonly deckScheduler: (folderId: string) => {
    readonly chrono: { readonly difference: (a: Date, b: Date) => number };
    readonly model: { readonly forgettingCurve: (card: Readonly<ExtendedSchedulerCard>, elapsed: number) => number };
  };
}

// 8 项只读能力。候选阶段用库、配额设置、牌组、时间、会话及锁定集合；排序再用卡状态和调度器。
// 两个阶段各自接收窄接口，不在候选循环中复制配置或包装服务。
export interface QueueContext extends CandidateContext, Pick<QueueOrderContext, 'card' | 'deckScheduler'> {
  readonly settings: QuotaContext['settings'] & QueueOrderContext['settings'];
  readonly profiles: Readonly<Pick<QuotaContext['profiles'], 'hasReadingLimitOverride'>> & {
    readonly folders: QueueOrderContext['profiles']['folders'];
    readonly resolve: (
      id: string | null,
    ) => ReturnType<QuotaContext['profiles']['resolve']> & ReturnType<QueueOrderContext['profiles']['resolve']>;
  };
}

export function reviewQueueCounts(
  context: Pick<QuotaContext, 'repository' | 'now' | 'active'>,
  blocked: string,
  learnAheadMs: number,
) {
  const now = context.now(),
    folderId = context.active().folderId;
  const scope =
    !folderId || isReviewDeckId(folderId) ? reviewDeckScope(folderId) : deckScopeOn('r.folder_id', folderId);
  const lock = unlockedFilter(blocked, 'r.node_id');
  const horizon = now + learnAheadMs;

  const rows = queryQueueCountsByDeck(context.repository, lock, scope, now, horizon);
  const direct = new Map<string, DailySlots>();
  const dayLearningByDeck = new Map<string, number>();
  const intradayLearningByDeck = new Map<string, number>();
  let intradayLearning = 0;
  for (const row of rows) {
    const id = String(row.id);
    direct.set(id, { new: Number(row.fresh), review: Number(row.review), reading: 0 });
    const il = Number(row.intradayLearning);
    intradayLearning += il;
    if (il > 0) intradayLearningByDeck.set(id, il);
    const dl = Number(row.dayLearning);
    if (dl > 0) dayLearningByDeck.set(id, dl);
  }
  return { direct, intradayLearning, intradayLearningByDeck, dayLearningByDeck };
}

export function interleave<T>(review: T[], fresh: T[]): T[] {
  const result: T[] = [];
  if (!fresh.length) return [...review];
  if (!review.length) return [...fresh];
  const ratio = (review.length + 1) / (fresh.length + 1);
  let i = 0,
    j = 0;
  while (i < review.length || j < fresh.length) {
    if (j >= fresh.length) {
      result.push(review[i++]);
      continue;
    }
    if (i >= review.length) {
      result.push(fresh[j++]);
      continue;
    }
    if ((j + 1) * ratio < i + 1) result.push(fresh[j++]);
    else result.push(review[i++]);
  }
  return result;
}

export function buildQueue(context: QueueContext): string[] {
  const session = context.active();
  const now = context.now();
  const limited = collectCandidates(context, session.folderId, now);
  const parsedStates = loadCandidateDetails(context.repository, limited);
  const arranged = orderCandidates(context, limited, parsedStates, now);
  return prioritizePrerequisites(context.repository, arranged);
}

function collectCandidates(context: CandidateContext, folderId: string | null, now: number): Row[] {
  const { repository, settings } = context;
  const blocked = context.blockedJson();
  const slots = dailySlots(context);
  const limited: Row[] = [];
  const lock = unlockedFilter(blocked, 'r.node_id');
  const cardScope =
    !folderId || isReviewDeckId(folderId) ? reviewDeckScope(folderId) : deckScopeOn('r.folder_id', folderId);
  const stageStreams = [[1, 3], [2], [0]] as const;
  outer: for (const stages of stageStreams) {
    const iter = iterateReviewStageCandidates(repository, lock, cardScope, stages, now);
    for (const row of iter) {
      if (row.stage === 0 || row.stage === 2 || Number(row.day_learning) === 1) {
        const kind = row.stage === 0 ? 'new' : 'review';
        const chain = quotaChain(context, String(row.review_deck_id), slots);
        if (chain.some(remaining => remaining[kind] <= 0)) continue;
        for (const remaining of chain) {
          remaining[kind]--;
          if (kind === 'review' && !settings.newCardsIgnoreReviewLimit) {
            remaining.new = Math.min(remaining.new, remaining.review);
          }
        }
      }
      limited.push({ ...row });
      if (limited.length === 500) break outer;
    }
  }
  return limited;
}

function loadCandidateDetails(repository: QueueReader, limited: Row[]) {
  const parsedStates = new Map<string, ReviewIntervalStateLike>();
  if (limited.length) {
    const detailMap = new Map<string, Row>(
      queryReviewCandidateDetails(
        repository,
        limited.map(r => String(r.id)),
      ).map(r => [String(r.id), r]),
    );
    for (const row of limited) {
      const detail = detailMap.get(String(row.id));
      if (detail) {
        row.created_at = detail.created_at;
        row.state = detail.state;
        row.algorithm_version = detail.algorithm_version;
        if (typeof detail.state === 'string') {
          try {
            const parsed = JSON.parse(detail.state);
            row.final_interval_days = parsed?.finalIntervalDays ?? null;
            row.state_due_at = parsed?.dueAt ?? null;
            if (parsed && typeof parsed === 'object')
              parsedStates.set(String(row.id), parsed as ReviewIntervalStateLike);
          } catch {}
        }
      }
    }
  }
  return parsedStates;
}

function orderCandidates(
  context: QueueOrderContext,
  limited: readonly Readonly<Row>[],
  parsedStates: ReadonlyMap<string, ReviewIntervalStateLike>,
  now: number,
): string[] {
  const { settings, profiles } = context;
  const at = new Date(now);
  const retrievabilityOf = new Map<string, number>();
  const lastReviewOf = new Map<string, number>();
  const ordered = assembleReviewPriorityQueue(
    limited.map(row => {
      const id = String(row.id),
        deckId = String(row.review_deck_id);
      const pathIds: string[] = [];
      for (let current: string | null = deckId; current; current = profiles.folders.get(current)?.parentId ?? null)
        pathIds.unshift(current);
      pathIds.push(id);
      if (row.stage === 0) return { id, pathIds, priority: 5 as const, retrievability: 1 };
      if (row.stage === 1 || row.stage === 3) return { id, pathIds, priority: 5 as const, retrievability: -1 };
      const scheduler = context.deckScheduler(deckId),
        card = context.card(row);
      if (card.lastReviewAt) lastReviewOf.set(id, card.lastReviewAt.getTime());
      const elapsed = card.lastReviewAt ? scheduler.chrono.difference(card.lastReviewAt, at) : 0;
      const retrievability = scheduler.model.forgettingCurve(card, elapsed);
      retrievabilityOf.set(id, retrievability);
      return { id, pathIds, priority: 5 as const, retrievability };
    }),
    { disperse: settings.directoryDispersion !== false },
  ).map(row => row.id);

  const stages = new Map(limited.map(row => [String(row.id), Number(row.stage)]));
  const dueAt = new Map(limited.map(row => [String(row.id), Number(row.due_at)]));
  const groups: { learning: string[]; review: string[]; fresh: string[] } = { learning: [], review: [], fresh: [] };

  const dayLearning = new Map(limited.map(row => [String(row.id), Number(row.day_learning || 0)]));
  const interdayIds: string[] = [];
  for (const id of ordered) {
    const stage = stages.get(id);
    const interday = (stage === 1 || stage === 3) && dayLearning.get(id) === 1;
    if (interday) interdayIds.push(id);
    (stage === 0 ? groups.fresh : stage === 2 || interday ? groups.review : groups.learning).push(id);
  }

  const folders = new Map(limited.map(row => [String(row.id), String(row.review_deck_id ?? '')]));
  const dayIndex = Math.floor((now - Date.UTC(2020, 0, 1)) / 86400000);
  const stableHash = (value: string) => {
    let hash = 2166136261 ^ dayIndex;
    for (let i = 0; i < value.length; i++) {
      hash ^= value.charCodeAt(i);
      hash = Math.imul(hash, 16777619) >>> 0;
    }
    return hash;
  };
  const folderPath = (folderId: string) => {
    const parts: string[] = [];
    let cursor: string | null | undefined = folderId;
    for (let guard = 0; cursor && guard < 32; guard++) {
      const folder = profiles.folders.get(cursor);
      if (!folder) break;
      parts.unshift(folder.title);
      cursor = folder.parentId;
    }
    return parts.join('/');
  };
  const pathOf = (id: string) => folderPath(folders.get(id) || '');
  const createdAt = new Map(
    limited.map(row => {
      const raw = row.created_at;
      const ms = typeof raw === 'number' ? raw : typeof raw === 'string' && raw ? Date.parse(raw) : 0;
      return [String(row.id), Number.isFinite(ms) ? ms : 0];
    }),
  );

  const gather = settings.newCardGatherOrder || 'position';
  if (gather === 'deck' || gather === 'deckThenRandom') {
    const base = (a: string, b: string) => pathOf(a).localeCompare(pathOf(b));
    groups.fresh.sort(
      gather === 'deck'
        ? (a, b) => base(a, b) || (a < b ? -1 : 1)
        : (a, b) => base(a, b) || stableHash(a) - stableHash(b),
    );
  } else if (gather === 'lowest')
    groups.fresh.sort((a, b) => (Number(createdAt.get(a)) || 0) - (Number(createdAt.get(b)) || 0) || (a < b ? -1 : 1));
  else if (gather === 'highest')
    groups.fresh.sort((a, b) => -(Number(createdAt.get(a)) || 0) + (Number(createdAt.get(b)) || 0) || (a < b ? -1 : 1));
  else if (gather === 'random' || settings.newOrder === 'random')
    groups.fresh.sort((a, b) => stableHash(a) - stableHash(b));

  const intervalDays = new Map(
    limited.map(row => {
      const lastAt =
        row.last_review_at === null || row.last_review_at === undefined
          ? undefined
          : new Date(Number(row.last_review_at)).toISOString();
      const finalDays =
        row.final_interval_days === null || row.final_interval_days === undefined
          ? undefined
          : Number(row.final_interval_days);
      return [
        String(row.id),
        scheduledIntervalDays(
          {
            finalIntervalDays: finalDays,
            dueAt: row.state_due_at ? String(row.state_due_at) : undefined,
            scheduledDays: Number(row.scheduled_days || 0),
            state: Number(row.stage),
            dayLearning: Number(row.day_learning || 0),
            lastReviewAt: lastAt,
          },
          Number(row.due_at),
          settings.dayStartHour,
        ),
      ];
    }),
  );
  const reviewIntervals = new Map<string, ThreeLayerInterval>();
  for (const row of limited) {
    if (Number(row.stage) !== 2) continue;
    const id = String(row.id);
    const profile = profiles.resolve(String(row.review_deck_id ?? ''));
    const maximumDays = Math.max(1, Math.round(Number(profile.maximumInterval) || 36500));
    const interval = reviewStateInterval(
      parsedStates.get(id),
      Number(row.due_at),
      settings.dayStartHour,
      maximumDays,
      lastReviewOf.get(id),
    );
    if (interval) reviewIntervals.set(id, interval);
  }
  // 出队门槛已由 SQL 按实际 due_at 判定；相对逾期率改按算法到期日与算法整数间隔计算。
  const relativeOverdue = (id: string) => {
    const layers = reviewIntervals.get(id);
    if (layers) return relativeOverdueRate(now, layers, settings.dayStartHour);
    const days = intervalDays.get(id) || 0;
    if (days <= 0) return Number.POSITIVE_INFINITY;
    const last = lastReviewOf.get(id);
    const elapsed =
      last !== undefined ? Math.max(0, (now - last) / 86400000) : (now - (dueAt.get(id) || 0)) / 86400000 + days;
    return elapsed / days;
  };
  const easeOf = new Map(limited.map(row => [String(row.id), Number(row.difficulty ?? 0)]));
  const tie = (a: string, b: string) => stableHash(a) - stableHash(b);
  switch (settings.reviewOrder) {
    case 'relative':
      groups.review.sort((a, b) => relativeOverdue(b) - relativeOverdue(a) || tie(a, b));
      break;
    case 'intervals':
      groups.review.sort((a, b) => (intervalDays.get(a) || 0) - (intervalDays.get(b) || 0) || tie(a, b));
      break;
    case 'intervalsDesc':
      groups.review.sort((a, b) => (intervalDays.get(b) || 0) - (intervalDays.get(a) || 0) || tie(a, b));
      break;
    case 'ease':
      groups.review.sort((a, b) => (easeOf.get(b) || 0) - (easeOf.get(a) || 0) || tie(a, b));
      break;
    case 'easeDesc':
      groups.review.sort((a, b) => (easeOf.get(a) || 0) - (easeOf.get(b) || 0) || tie(a, b));
      break;
    case 'retrievability':
      groups.review.sort((a, b) => (retrievabilityOf.get(a) || 0) - (retrievabilityOf.get(b) || 0) || tie(a, b));
      break;
    case 'retrievabilityDesc':
      groups.review.sort((a, b) => (retrievabilityOf.get(b) || 0) - (retrievabilityOf.get(a) || 0) || tie(a, b));
      break;
    case 'due':
      groups.review.sort((a, b) => (dueAt.get(a) || 0) - (dueAt.get(b) || 0) || tie(a, b));
      break;
    case 'dueThenDeck':
      groups.review.sort(
        (a, b) => (dueAt.get(a) || 0) - (dueAt.get(b) || 0) || pathOf(a).localeCompare(pathOf(b)) || tie(a, b),
      );
      break;
    case 'deckThenDue':
      groups.review.sort(
        (a, b) => pathOf(a).localeCompare(pathOf(b)) || (dueAt.get(a) || 0) - (dueAt.get(b) || 0) || tie(a, b),
      );
      break;
    case 'added':
      groups.review.sort((a, b) => (createdAt.get(a) || 0) - (createdAt.get(b) || 0) || tie(a, b));
      break;
    case 'addedDesc':
      groups.review.sort((a, b) => (createdAt.get(b) || 0) - (createdAt.get(a) || 0) || tie(a, b));
      break;
    case 'random':
      groups.review.sort(tie);
      break;
    default:
      break;
  }
  if (interdayIds.length) {
    const mix = settings.interdayLearningMix || 'mixed';
    const interdaySet = new Set(interdayIds);
    const reviews = groups.review.filter(id => !interdaySet.has(id));
    if (mix === 'before') groups.review = [...interdayIds, ...reviews];
    else if (mix === 'after') groups.review = [...reviews, ...interdayIds];
    else groups.review = interleave(reviews, interdayIds);
  }
  const order = settings.newReviewOrder || 'mixed';
  const arranged =
    order === 'newFirst'
      ? [...groups.learning, ...groups.fresh, ...groups.review]
      : order === 'reviewFirst'
        ? [...groups.learning, ...groups.review, ...groups.fresh]
        : [...groups.learning, ...interleave(groups.review, groups.fresh)];
  return arranged;
}
