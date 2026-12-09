/** 复习/待办会话计数、出卡推进、快照构造与卡片状态读取。 */
import { randomUUID } from 'node:crypto';
import { t } from '../core/i18n';
import { isReviewDeckId, type FolderCounts, type Material, type StudyItem, type StudySnapshot } from '../core/model';
import type { StudySettings } from '../core/settings';
import { studyDayInterval } from '../core/study-day';
import type { Repository } from '../data/database';
import type { DeckProfiles } from '../folders/decks';
import { pushSchedule, type PushContext } from '../reading/push';
import { previewFsrsGrades, type GradeContext } from './grade';
import { cardStudyScope, deckScopeOn, reviewQueueCounts, unlockedFilter } from './queue';
import { dailySlots, hasDailyQuota, type DailySlots, type QuotaContext } from './quota';
import { availableByFolder, type StatsContext } from './stats';

type Row = Record<string, unknown>;

export interface SessionState {
  id: string;
  folderId: string | null;
  mode: 'cards' | 'reading';
  queue: string[];
  current: string | null;
  token: string;
  shownAt: number;
  completed: number;
  postponed: number;
  history: string[];
  dayStart: number;
}

export interface SessionViewDeps {
  repository: Repository;
  profiles: DeckProfiles;
  settings: StudySettings;
  now: () => number;
  learnAheadMs: () => number;
  blockedCards: () => { ids: Set<string>; json: string };
  ensureSessionDay: (session: SessionState) => void;
  cleanupBuriedTags: (now: number) => void;
  quotaContext: (session?: SessionState) => QuotaContext;
  statsContext: () => StatsContext;
  gradeContext: () => GradeContext;
  pushContext: () => PushContext;
  counts: () => Record<string, FolderCounts>;
  statsCacheTotal: () => FolderCounts;
  statsCacheDirect: () => Map<string, DailySlots>;
  candidates: (session: SessionState) => string[];
  stateRow: (node: Material, mode: 'cards' | 'reading') => Row | undefined;
  ready: (id: string, mode: 'cards' | 'reading') => unknown;
  matchesMode: (node: Material, session: SessionState, row?: Row | null) => boolean;
  quotaDeck: (node: Material, session: SessionState, row: Row) => string | null;
  priority: (id: string) => number;
  lastGradedId: () => string | undefined;
}

export function buildNodeState(repository: Repository, now: number, priority: (id: string) => number, id: string) {
  const node = repository.getNode(id);
  if (!node || node.kind === 'folder') return null;
  const review = repository.query('SELECT * FROM review_cards WHERE node_id=?').get(id);
  const push = repository.query('SELECT * FROM reading_state WHERE node_id=?').get(id);
  const active = node.kind === 'cloze' && !!review?.enabled;
  const buriedReview = Number(review?.buried_until || 0) > now;
  const buriedTodo = Number(push?.buried_until || 0) > now;
  const buried = buriedReview || buriedTodo;
  const hold = Boolean(repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'").get(id));
  const lastRead = repository
    .query('SELECT action FROM reading_log WHERE node_id=? AND undone_at IS NULL ORDER BY reviewed_at DESC LIMIT 1')
    .get(id);
  const dismissed = !push?.enabled && lastRead?.action === 'dismiss';
  const reviewed = Boolean(review && Number(review.stage || 0) > 0);
  return {
    enabled: node.kind === 'cloze' ? !!review?.enabled : !!push?.enabled,
    reviewEnabled: active,
    pushEnabled: !!push?.enabled,
    buried: !!buried,
    buriedReview,
    buriedTodo,
    hold,
    dismissed,
    reviewed,
    priority: node.priority,
    effectivePriority: priority(id),
    kind: active ? 'fsrs' : 'reading',
    dueAt: (active ? review : push)?.due_at || null,
    readingPosition: Number(push?.reading_position || 0),
  };
}

export function computeSessionCounts(
  deps: SessionViewDeps,
  session: SessionState,
  blocked: string,
): StudySnapshot['counts'] {
  const quota = deps.quotaContext(session),
    slots = dailySlots(quota),
    context = deps.statsContext();
  if (session.mode === 'cards') {
    const { direct, intradayLearning, dayLearningByDeck } = reviewQueueCounts(quota, blocked, deps.learnAheadMs());
    const deckId = session.folderId && isReviewDeckId(session.folderId) ? session.folderId : null;
    if (session.folderId && !deckId) slots.set(null, { new: Infinity, review: Infinity, reading: Infinity });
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
    const available = availableByFolder(context, slots, direct).get(deckId);
    return {
      new: available?.new ?? 0,
      learning: intradayLearning + dayLearning,
      review: available?.review ?? 0,
      readingDue: 0,
    };
  }
  const byFolder = deps.counts();
  const counts = session.folderId ? byFolder[session.folderId] : deps.statsCacheTotal();
  const available = availableByFolder(context, slots, deps.statsCacheDirect()).get(session.folderId);
  return {
    new: counts?.new ?? 0,
    learning: counts?.learning ?? 0,
    review: counts?.review ?? 0,
    readingDue: available?.reading ?? 0,
  };
}

export function advanceSessionNext(deps: SessionViewDeps, session: SessionState): void {
  deps.ensureSessionDay(session);
  const blocked = deps.blockedCards();
  session.current = null;
  const now = deps.now();
  if (session.mode !== 'reading') {
    const lock = unlockedFilter(blocked.json, 'r.node_id');
    const cardScope = cardStudyScope(session.folderId);
    const urgent = deps.repository
      .query(`${lock.cte}SELECT r.node_id,r.day_learning FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND r.stage IN(1,3)
        AND COALESCE(r.day_learning,0)=0 AND COALESCE(r.buried_until,0)<=? AND r.due_at<=? AND ${lock.clause} ${cardScope.filter}
        ORDER BY (r.reps=0), r.due_at, r.learning_step, r.node_id LIMIT 1`)
      .get(...lock.args, now, now, ...cardScope.args);
    if (urgent) {
      session.current = String(urgent.node_id);
      session.token = randomUUID();
      session.shownAt = now;
      return;
    }
  }
  const quota = deps.quotaContext(session),
    slots = dailySlots(quota);
  queuePasses: for (let pass = 0; pass < 2; pass++) {
    if (!session.queue.length) {
      session.queue = deps.candidates(session);
      if (!session.queue.length) break queuePasses;
    }
    while (session.queue.length) {
      const id = session.queue.shift()!,
        node = deps.repository.getNode(id),
        row = node ? deps.stateRow(node, session.mode) : null;
      const ready = node ? deps.ready(id, session.mode) : 0;
      const isBlocked = session.mode === 'cards' && blocked.ids.has(id);
      if (
        node &&
        deps.matchesMode(node, session, row) &&
        ready &&
        row?.enabled &&
        !isBlocked &&
        Number(row.buried_until || 0) <= now &&
        Number(row.due_at) <= now &&
        hasDailyQuota(
          quota,
          deps.quotaDeck(node, session, row),
          Number(row.stage),
          slots,
          Number(row.due_at),
          Number(row.day_learning || 0),
        )
      ) {
        session.current = id;
        session.token = randomUUID();
        session.shownAt = now;
        return;
      }
    }
  }
  if (session.mode !== 'reading' && deps.learnAheadMs() > 0) {
    const lock = unlockedFilter(blocked.json, 'r.node_id');
    const cardScope = cardStudyScope(session.folderId);
    const aheadRows = deps.repository
      .query(`${lock.cte}SELECT r.node_id FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND r.stage IN(1,3)
        AND COALESCE(r.day_learning,0)=0 AND r.due_at<=? AND COALESCE(r.buried_until,0)<=? AND ${lock.clause} ${cardScope.filter}
        ORDER BY (r.reps=0), r.due_at, r.learning_step, r.node_id LIMIT 2`)
      .all(...lock.args, now + deps.learnAheadMs(), now, ...cardScope.args) as Row[];
    const lastId = deps.lastGradedId();
    const ahead = aheadRows.find(row => String(row.node_id) !== lastId) ?? aheadRows[0];
    if (ahead) {
      session.current = String(ahead.node_id);
      session.token = randomUUID();
      session.shownAt = now;
      return;
    }
  }
}

export function buildSessionSnapshot(deps: SessionViewDeps, session: SessionState): StudySnapshot {
  deps.ensureSessionDay(session);
  const now = deps.now();
  deps.cleanupBuriedTags(now);
  const blocked = deps.blockedCards();
  let item: StudyItem | null = null;
  if (session.current && (session.mode !== 'cards' || !blocked.ids.has(session.current))) {
    const node = deps.repository.getNode(session.current),
      row = node ? deps.stateRow(node, session.mode) : null;
    if (node && row && deps.matchesMode(node, session, row)) {
      const isReview = session.mode === 'cards';
      const preview = isReview
        ? previewFsrsGrades(deps.gradeContext(), { node, before: row, now }).map(
            ({ result, dueAt, finalIntervalDays }, idx) => ({
              rating: (idx + 1) as 1 | 2 | 3 | 4,
              dueAt,
              ...(result.card.state === 2 ? { days: finalIntervalDays } : {}),
            }),
          )
        : [];
      const readPreview = !isReview ? pushSchedule(deps.pushContext(), node.id, row, 'read', now) : null;
      const laterPreview = !isReview ? pushSchedule(deps.pushContext(), node.id, row, 'later', now) : null;
      item = {
        id: node.id,
        token: session.token,
        kind: isReview ? 'fsrs' : 'reading',
        isTest: node.kind === 'cloze',
        title: node.title,
        state: isReview
          ? row.stage === 0
            ? 'new'
            : row.stage === 2
              ? 'review'
              : 'learning'
          : row.reps === 0
            ? 'new'
            : 'review',
        priority: deps.priority(node.id),
        revision: Number(row.revision),
        preview,
        ...(!isReview && readPreview && laterPreview
          ? {
              pushPreview: {
                read: readPreview.dueAt,
                later: laterPreview.dueAt,
                readDays:
                  readPreview.interval >= 86400000
                    ? studyDayInterval(now, readPreview.dueAt, deps.settings.dayStartHour)
                    : undefined,
                laterDays: studyDayInterval(now, laterPreview.dueAt, deps.settings.dayStartHour),
              },
            }
          : {}),
      };
    }
  }
  let nextDueAt: number | null = null;
  if (session.mode === 'cards') {
    const lock = unlockedFilter(blocked.json, 'r.node_id');
    const cardScope = cardStudyScope(session.folderId);
    const next = deps.repository
      .query(`${lock.cte}SELECT r.due_at FROM review_cards r
      WHERE r.enabled=1 AND r.eligible=1 AND ${lock.clause} ${cardScope.filter}
      ORDER BY r.due_at ASC LIMIT 1`)
      .get(...lock.args, ...cardScope.args);
    nextDueAt = next?.due_at ? Number(next.due_at) : null;
  } else {
    const readScope = deckScopeOn('s.folder_id', session.folderId);
    const minDue = deps.repository
      .query(`SELECT s.due_at FROM reading_state s
      WHERE s.enabled=1 AND s.eligible=1 AND COALESCE(s.buried_until,0)<=s.due_at ${readScope.filter}
      ORDER BY s.due_at ASC LIMIT 1`)
      .get(...readScope.args) as Row | undefined;
    const minBuried = deps.repository
      .query(`SELECT MIN(s.buried_until) AS due_at FROM reading_state s
      WHERE s.enabled=1 AND s.eligible=1 AND COALESCE(s.buried_until,0)>s.due_at ${readScope.filter}`)
      .get(...readScope.args) as Row | undefined;
    const d1 = minDue?.due_at ? Number(minDue.due_at) : null;
    const d2 = minBuried?.due_at ? Number(minBuried.due_at) : null;
    nextDueAt = d1 !== null && d2 !== null ? Math.min(d1, d2) : (d1 ?? d2);
  }
  const shown = computeSessionCounts(deps, session, blocked.json);
  const folderTitle = session.folderId
    ? (deps.profiles.folders.get(session.folderId)?.title ?? t('牌组'))
    : session.mode === 'cards'
      ? t('全部牌组')
      : t('全部待办');
  return {
    sessionId: session.id,
    folderId: session.folderId,
    folderTitle,
    mode: session.mode,
    item,
    completed: session.completed,
    canUndo: session.history.length > 0,
    nextDueAt,
    postponed: session.postponed,
    counts: { new: shown.new, learning: shown.learning, review: shown.review, readingDue: shown.readingDue },
  };
}

import { readSchedule, recordStudyChange, sameSchedule, writeSchedule, type Schedule } from '../sync/study-changes';
import type { BuryChange } from './enrollment';

export function runUndoPause(
  repository: Repository,
  now: () => number,
  change: { id: string; before: Schedule; after: Schedule },
): boolean {
  let stale = false;
  repository.transaction(() => {
    const current = readSchedule(repository, change.id);
    if (!current) return;
    if (sameSchedule(current, change.after)) {
      writeSchedule(repository, change.id, change.before);
      recordStudyChange(repository, change.id, now(), current, change.before);
      return;
    }
    stale = true;
    const at = now();
    repository.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(change.id);
    repository.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(change.id);
    const after = readSchedule(repository, change.id);
    if (current && after) recordStudyChange(repository, change.id, at, current, after);
  });
  return stale;
}

export function runUndoBury(repository: Repository, now: () => number, { id, before, after }: BuryChange): void {
  repository.transaction(() => {
    const current = readSchedule(repository, id);
    if (
      !repository.getNode(id) ||
      !current ||
      !sameSchedule(current, after) ||
      current.reading.due_at !== after.reading.due_at ||
      current.review?.due_at !== after.review?.due_at
    )
      throw Error(t('卡片的排程已变化，无法撤销。'));
    writeSchedule(repository, id, before);
    repository.query('UPDATE review_cards SET buried_until=0 WHERE node_id=?').run(id);
    repository.query('UPDATE reading_state SET buried_until=0 WHERE node_id=?').run(id);
    recordStudyChange(repository, id, now(), current, before);
  });
}

export function runSetCardTag(
  repository: Repository,
  callbacks: {
    setHold: (id: string, on: boolean) => void;
    bury: (id: string) => void;
    unbury: (id: string) => void;
    invalidate: () => void;
  },
  id: string,
  tag: string,
  on: boolean,
): void {
  const node = repository.getNode(id);
  if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
  const value = tag.trim();
  if (!value || /\s/u.test(value)) throw Error(t('标签不能带空格。'));
  if (value === 'hold') {
    callbacks.setHold(id, on);
    return;
  }
  if (value === 'buried') {
    if (on) callbacks.bury(id);
    else callbacks.unbury(id);
    return;
  }
  if (value === 'leech') {
    if (on) repository.query("INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,'leech')").run(id);
    else repository.query("DELETE FROM node_tags WHERE node_id=? AND tag='leech'").run(id);
    callbacks.invalidate();
    return;
  }
  if (on) repository.query('INSERT OR IGNORE INTO node_tags(node_id,tag) VALUES(?,?)').run(id, value);
  else repository.query('DELETE FROM node_tags WHERE node_id=? AND tag=?').run(id, value);
  callbacks.invalidate();
}
