/** 查询复习及阅读数量、历史统计、卡片信息与预测。 */
import { t } from '../core/i18n';
import {
  DEFAULT_REVIEW_DECK_ID,
  isReviewDeckId,
  isSystemFolderId,
  type FolderCounts,
  type PrerequisiteState,
} from '../core/model';
import type { Repository } from '../data/database';
import type { DeckProfiles } from '../folders/decks';
import type { StudySettings, ReviewSettings } from '../core/settings';
import type { DailySlots } from './quota';
import { dayStartMs } from '../core/study-day';
import { deckChain, scheduledIntervalDays } from './quota';
import {
  inDeck,
  inReviewDeck,
  studyScope,
  readingDue,
  readingEligible,
  readingReleaseAt,
  unlockedFilter,
} from './queue';
import { validRecall } from './optimizer';
import { profileKey } from '../folders/decks';
import { DefaultScheduler, Rating } from 'ts-fsrs';
import { parseSchedule, studyChangeSession, type Schedule } from '../sync/study-changes';
import { computeAnkiStats, studyDayDateKey, type StatsFilter } from './stats-graphs';

type Row = Record<string, unknown>;
type Scheduler = Awaited<ReturnType<typeof DefaultScheduler>>;

export interface StatsContext {
  repository: Repository;
  profiles: DeckProfiles;
  settings: StudySettings;
  now(): number;

  learnAheadMs(): number;

  blockedJson(): string;

  card(row: Row): any;
  schedulerForDeck(folderId: string | null): {
    chrono: { difference(a: Date, b: Date): number };
    model: { forgettingCurve(card: any, elapsed: number): number };
  };

  prerequisites(id: string): PrerequisiteState;

  leechLapses(id: string): number;

  schedulerFor(settings: ReviewSettings): Promise<Scheduler>;
}

export interface CountsSnapshot {
  value: Record<string, FolderCounts>;
  total: FolderCounts;
  direct: Map<string, DailySlots>;
}

export function computeCounts(context: StatsContext): CountsSnapshot {
  const { repository, profiles } = context;
  const now = context.now(),
    horizon = now + context.learnAheadMs();
  const lock = unlockedFilter(context.blockedJson(), 'r.node_id');
  const result: Record<string, FolderCounts> = {},
    direct = new Map<string, DailySlots>();
  const zero = (): FolderCounts => ({ new: 0, learning: 0, review: 0, readingDue: 0, fsrsDue: 0 }),
    total = zero();
  for (const folder of profiles.folders.values()) result[folder.id] = zero();
  for (const row of repository
    .query("SELECT id FROM nodes WHERE kind='folder' AND deleted_at IS NULL")
    .all() as Row[]) {
    const fid = String(row.id);
    if (!result[fid]) result[fid] = zero();
  }

  const revRows = repository
    .query(`${lock.cte}SELECT r.folder_id,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage IN(1,3) AND (CASE WHEN COALESCE(r.day_learning,0)=1 THEN r.due_at<=? ELSE r.due_at<=? END) THEN 1 ELSE 0 END) AS learning,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.due_at<=? THEN 1 ELSE 0 END) AS fsrsDue
    FROM review_cards r
    WHERE r.enabled=1 AND r.eligible=1 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause}
    GROUP BY r.folder_id`)
    .all(...lock.args, now, now, horizon, now, now, horizon, now) as Row[];

  for (const row of revRows) {
    if (row.folder_id === null || row.folder_id === undefined) continue;
    const fid = String(row.folder_id);
    const entry = result[fid] || (result[fid] = zero());
    entry.new += Number(row.fresh);
    entry.learning += Number(row.learning);
    entry.review += Number(row.review);
    entry.fsrsDue += Number(row.fsrsDue);
  }

  const readRows = repository
    .query(`SELECT s.folder_id,COUNT(*) AS readingDue
    FROM reading_state s
    WHERE s.enabled=1 AND s.eligible=1 AND s.due_at<=? AND COALESCE(s.buried_until,0)<=?
    GROUP BY s.folder_id`)
    .all(now, now) as Row[];

  for (const row of readRows) {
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
  const profiles = context.profiles,
    children = new Map<string | null, string[]>();
  const available = new Map<string | null, DailySlots>();
  const cap = (count: DailySlots, limit: DailySlots): DailySlots => {
    const review = Math.min(count.review, limit.review);
    const maxNew = context.settings.newCardsIgnoreReviewLimit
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
  const { profiles, repository } = context,
    now = context.now(),
    horizon = now + context.learnAheadMs();
  const result = Object.fromEntries(
    [...profiles.folders.keys()]
      .filter(isReviewDeckId)
      .map(id => [id, { new: 0, learning: 0, review: 0, readingDue: 0, fsrsDue: 0, total: 0 }]),
  );
  const direct = new Map<string, DailySlots>();

  const totalRows = repository
    .query('SELECT review_deck_id AS deckId,total FROM review_deck_totals WHERE total>0')
    .all() as Row[];
  for (const row of totalRows) {
    const id = String(row.deckId),
      cnt = Number(row.total);
    for (const parent of deckChain(profiles, id)) {
      if (result[parent]) result[parent].total += cnt;
    }
  }

  const lock = unlockedFilter(context.blockedJson(), 'r.node_id');
  const rows = repository
    .query(`${lock.cte}SELECT r.review_deck_id AS deckId,
    SUM(CASE WHEN r.stage=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS fresh,
    SUM(CASE WHEN r.stage=2 AND r.due_at<=? THEN 1 ELSE 0 END) AS review,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? THEN 1 ELSE 0 END) AS intradayLearning,
    SUM(CASE WHEN r.stage IN(1,3) AND COALESCE(r.day_learning,0)=1 AND r.due_at<=? THEN 1 ELSE 0 END) AS dayLearning,
    SUM(CASE WHEN r.due_at<=? THEN 1 ELSE 0 END) AS due
    FROM review_cards r
    WHERE r.enabled=1 AND r.eligible=1 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause}
    GROUP BY r.review_deck_id`)
    .all(...lock.args, now, now, horizon, now, now, horizon, now) as Row[];
  for (const row of rows) {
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
  const node = context.repository.getNode(input.id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  const r = context.repository.query('SELECT * FROM review_cards WHERE node_id=?').get(node.id) as Row | undefined;
  const push = context.repository.query('SELECT * FROM reading_state WHERE node_id=?').get(node.id),
    now = context.now();
  const reviewDeckId = node.kind === 'cloze' ? String(r?.review_deck_id ?? DEFAULT_REVIEW_DECK_ID) : null;
  const profile = context.profiles.resolve(reviewDeckId ?? node.folderId);
  const reviewDeckPath =
    reviewDeckId && context.profiles.folders.has(reviewDeckId)
      ? context.profiles.configuration(reviewDeckId).path
      : null;
  const offset = Math.max(0, Math.floor(Number(input.offset) || 0)),
    horizon = Math.max(1, Math.min(36500, Number(input.horizon) || 180));

  const eventFilter = `node_id=? AND session_id=? AND kind='schedule'
    AND json_extract(json_extract(after_state,'$.details'),'$.action') IN ('queue','tags')`;
  const total = Number(
    context.repository
      .query(`SELECT
    (SELECT count(*) FROM review_log WHERE node_id=?)+
    (SELECT count(*) FROM study_operations WHERE ${eventFilter}) AS n`)
      .get(node.id, node.id, studyChangeSession)!.n,
  );
  const everReviewed =
    Number(context.repository.query('SELECT count(*) n FROM review_log WHERE node_id=?').get(node.id)!.n) > 0;
  const history = (
    context.repository
      .query(`
    SELECT 'review' AS source,event_id AS id,reviewed_at AS at,rating,details,before_state,after_state,undone_at
      FROM review_log WHERE node_id=?
    UNION ALL
    SELECT 'event',event_id,reviewed_at,NULL,json_extract(after_state,'$.details'),
      before_state,json_extract(after_state,'$.schedule'),undone_at
      FROM study_operations WHERE ${eventFilter}
    ORDER BY at DESC,id DESC LIMIT 100 OFFSET ?`)
      .all(node.id, node.id, studyChangeSession, offset) as Row[]
  ).map(row => {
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
    const scheduler = context.schedulerForDeck(reviewDeckId),
      card = context.card(r);
    for (let i = 0; i <= 80; i++) {
      const days = (horizon * i) / 80,
        at = new Date(now + days * 86400000),
        elapsed = Math.max(0, scheduler.chrono.difference(card.lastReviewAt!, at));
      const probability = Math.max(0, Math.min(1, scheduler.model.forgettingCurve(card, elapsed)));
      curve.push({ days, probability });
    }
    retrievability = curve[0].probability;
  }

  const aggregate = context.repository
    .query(`SELECT MIN(CASE WHEN undone_at IS NULL THEN reviewed_at END) AS firstReview,
      MAX(CASE WHEN undone_at IS NULL THEN reviewed_at END) AS lastReview,
      SUM(CASE WHEN undone_at IS NULL THEN 1 ELSE 0 END) AS live
    FROM review_log WHERE node_id=?`)
    .get(node.id)!;
  let totalSeconds: number | null = null;
  try {
    const timeline = context.repository
      .query(`SELECT SUM(CAST(json_extract(details,'$.durationMs') AS REAL)) AS ms
      FROM review_log WHERE node_id=? AND undone_at IS NULL`)
      .get(node.id);
    if (timeline?.ms !== null && timeline?.ms !== undefined) totalSeconds = Number(timeline.ms) / 1000;
  } catch {
    totalSeconds = null;
  }
  const liveCount = Number(aggregate.live || 0);
  const intervalDays =
    r && state?.lastReviewAt ? scheduledIntervalDays(state, Number(r.due_at), context.settings.dayStartHour) : null;
  const elapsedDays = state?.lastReviewAt ? (now - new Date(state.lastReviewAt).getTime()) / 86400000 : null;
  return {
    id: node.id,
    title: node.title,
    kind: node.kind,
    path: context.repository
      .path(node.id)
      .map(n => n.title)
      .join(' / '),
    reviewDeckPath,
    prerequisites: context.prerequisites(node.id),
    tags: context.repository
      .query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag')
      .all(node.id)
      .map(row => String(row.tag)),
    leechCount: context.leechLapses(node.id),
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
    createdAt: context.repository.query('SELECT created_at FROM nodes WHERE id=?').get(node.id)?.created_at,
    updatedAt: context.repository.query('SELECT updated_at FROM nodes WHERE id=?').get(node.id)?.updated_at,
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
  if (input.query && input.query.trim()) context.repository.flushFtsDirty();
  const now = context.now(),
    days = Math.max(7, Math.min(366, Math.floor(Number(input.days) || 30))),
    start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  const from = start.getTime(),
    args: any[] = [],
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
  const summary = context.repository
    .query(`SELECT count(*) total,
    SUM(CASE WHEN n.kind='cloze' THEN 1 ELSE 0 END) tests,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=1 AND r.stage=0 AND n.study_ready=1 THEN 1 ELSE 0 END) newCards,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=1 AND r.stage>0 AND n.study_ready=1 THEN 1 ELSE 0 END) learned,
    SUM(CASE WHEN s.enabled=1 AND(n.kind!='cloze' OR r.enabled=0) THEN 1 ELSE 0 END) pushing,
    SUM(CASE WHEN n.kind='cloze' AND r.enabled=0 THEN 1 ELSE 0 END) suspended,
    SUM(CASE WHEN EXISTS(SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag='leech') THEN 1 ELSE 0 END) leeches
    FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id WHERE ${scope}`)
    .get(...args)!;
  const forecast = context.repository
    .query(`SELECT date(MAX(r.due_at,?)/1000,'unixepoch','localtime') day,count(*) count FROM review_cards r JOIN nodes n ON n.id=r.node_id LEFT JOIN reading_state s ON s.node_id=n.id
    WHERE ${scope} AND n.kind='cloze' AND n.study_ready=1 AND r.enabled=1 AND r.stage=2 AND r.due_at<=? GROUP BY day ORDER BY day`)
    .all(now, ...args, now + 3650 * 86400000);
  const addedRows = context.repository
    .query(`SELECT date(n.created_at,'localtime') day,count(*) count
    FROM nodes n LEFT JOIN review_cards r ON r.node_id=n.id LEFT JOIN reading_state s ON s.node_id=n.id WHERE ${scope} AND unixepoch(n.created_at)*1000>=? GROUP BY day ORDER BY day`)
    .all(...args, from) as Array<{ day: string; count: number }>;
  const { extra, ...anki } = computeAnkiStats(context, scope, args, input.span === 'all' ? 'all' : 'year', {
    fromMs: from,
    isGlobal,
  });
  return {
    title: input.folderId ? context.profiles.configuration(input.folderId).path : t('全部牌组'),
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
  if (input.query && input.query.trim()) context.repository.flushFtsDirty();
  const now = context.now(),
    hour = context.settings.dayStartHour;
  const span = input.span === 'all' ? 'all' : 'year';
  const days = Math.max(7, Math.min(366, Math.floor(Number(input.days) || 30))),
    start = new Date(now);
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - days + 1);
  const from = span === 'all' ? 0 : start.getTime(),
    args: any[] = [],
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
  const readingHistory = `FROM reading_log l JOIN nodes n ON n.id=l.node_id LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id`;
  const summary = context.repository
    .query(`SELECT SUM(CASE WHEN n.kind!='cloze' THEN 1 ELSE 0 END) total,
    SUM(CASE WHEN n.kind='topic' THEN 1 ELSE 0 END) topics,
    SUM(CASE WHEN n.kind='material' THEN 1 ELSE 0 END) materials,
    SUM(CASE WHEN n.kind!='cloze' AND s.enabled=1 THEN 1 ELSE 0 END) pushing,
    SUM(CASE WHEN n.kind!='cloze' AND COALESCE(s.enabled,0)=0 THEN 1 ELSE 0 END) stopped,
    SUM(CASE WHEN n.kind!='cloze' AND COALESCE(s.enabled,0)=0 AND (
      SELECT l.action FROM reading_log l WHERE l.node_id=n.id AND l.undone_at IS NULL ORDER BY l.reviewed_at DESC,l.event_id DESC LIMIT 1)='dismiss' THEN 1 ELSE 0 END) completed,
    COUNT(CASE WHEN ${readingEligible} THEN 1 END) eligible,
    COUNT(CASE WHEN ${readingDue} THEN 1 END) dueToday
    FROM nodes n LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE ${scope}`)
    .get(now, now, ...args)!;
  const actions = context.repository
    .query(`SELECT l.action,count(*) count ${readingHistory}
    WHERE ${scope} AND l.undone_at IS NULL AND l.reviewed_at>=? GROUP BY l.action`)
    .all(...args, from) as Array<{ action: string; count: number }>;
  const daily = context.repository
    .query(`SELECT date(l.reviewed_at/1000,'unixepoch','localtime') day,count(*) actions,
    SUM(CASE WHEN l.action='read' THEN 1 ELSE 0 END) reads,SUM(CASE WHEN l.action='dismiss' THEN 1 ELSE 0 END) done
    ${readingHistory} WHERE ${scope} AND l.undone_at IS NULL AND l.reviewed_at>=?
    GROUP BY day ORDER BY day`)
    .all(...args, from) as Array<{ day: string; actions: number; reads: number; done: number }>;
  const forecast = context.repository
    .query(`SELECT date(MAX(${readingReleaseAt},?)/1000,'unixepoch','localtime') day,count(*) count
    FROM reading_state s JOIN nodes n ON n.id=s.node_id LEFT JOIN review_cards r ON r.node_id=n.id
    WHERE ${scope} AND ${readingEligible} AND ${readingReleaseAt}<=?
    GROUP BY day ORDER BY day`)
    .all(now, ...args, now + 3650 * 86400000) as Array<{ day: string; count: number }>;
  const calendar: Record<string, number> = {};
  const todayStart = dayStartMs(now, hour);
  const todayDetail = { actionCount: 0, readCount: 0, laterCount: 0, soonCount: 0, doneCount: 0 };
  const allReadBuckets = context.repository
    .query(`SELECT CAST(l.reviewed_at/900000 AS INTEGER) AS bucket,l.action,COUNT(*) AS cnt ${readingHistory}
    WHERE ${scope} AND l.undone_at IS NULL GROUP BY bucket,l.action`)
    .all(...args) as Array<{ bucket: number; action: string; cnt: number }>;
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
  const folders = [...context.profiles.folders.keys()]
    .filter(id => !isReviewDeckId(id) && !isSystemFolderId(id))
    .map(id => ({ id, path: context.profiles.configuration(id).path }))
    .sort((a, b) => a.path.localeCompare(b.path, 'zh-Hans-CN'));
  const studiedDays = new Set(daily.map(row => String(row.day))).size;
  const countOf = (action: string) => Number(actions.find(row => row.action === action)?.count || 0);
  return {
    title: input.folderId ? context.profiles.configuration(input.folderId).path : t('全部目录'),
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
  const lock = unlockedFilter(context.blockedJson());
  const rows = context.repository
    .query(`${lock.cte}SELECT n.id,r.state,r.due_at,r.stage,r.algorithm_version,r.review_deck_id FROM review_cards r JOIN nodes n ON n.id=r.node_id
    WHERE r.enabled=1 AND n.kind='cloze' AND n.study_ready=1 AND n.deleted_at IS NULL AND ${lock.clause} ${scope.filter}`)
    .all(...lock.args, ...scope.args);
  const profiles = context.profiles;
  const history = context.repository
    .query(`SELECT r.review_deck_id,l.rating,COUNT(*) AS count
    FROM review_log l JOIN nodes n ON n.id=l.node_id JOIN review_cards r ON r.node_id=n.id
    WHERE n.kind='cloze' AND n.deleted_at IS NULL AND l.undone_at IS NULL AND ${validRecall} ${scope.filter}
    GROUP BY r.review_deck_id,l.rating`)
    .all(...scope.args);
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
        scheduler = await context.schedulerFor({ ...profile, desiredRetention: retention, enableShortTerm: false });
        schedulers.set(key, scheduler);
      }
      let card = context.card(row),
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
        card = context.card({ ...row, state: JSON.stringify(next), due_at: next.dueAt.getTime() });
        at = Math.max(at + day, card.dueAt.getTime());
      }
    }
    results.push({ retention, total: counts.reduce((sum, count) => sum + count, 0), peak: Math.max(...counts) });
  }
  return { days, cards: rows.length, historyCount, results };
}
