/** 检测卡复习会话状态机，自治持有当前复习会话与最近评分记录。 */
import { randomUUID } from 'node:crypto';
import { t } from '../../core/i18n';
import {
  type AgainChildCandidate,
  type AgainChildSelection,
  isReviewDeckId,
  type Material,
  type StudyItem,
  type StudySnapshot,
} from '../../core/model';
import { dayStartMs } from '../../core/study-day';
import type { Schedule } from '../../sync/op-reducers';
import { type QuotaContext, type StudyAnalytics } from '../analytics';
import type { StudyCacheHub } from '../cache-bus';
import {
  applyFsrsGrade,
  type DeckSchedulerPool,
  type GradeContext,
  type GradeRow,
  parseReviewCardState,
  previewFsrsGrades,
} from '../deck-scheduler';
import type { BuryChange, StudyLifecycle } from '../lifecycle';
import type { QueueContext } from '../queue';
import type { FilteredClozeFilter, StudyStore } from '../store';
import {
  buildFilteredQueue,
  buildReviewCandidates,
  computeReviewSessionCounts,
  findLearnAheadCloze,
  findUrgentLearningCloze,
  nextReviewDueAt,
} from './queue-planner';
import {
  childOperations,
  findUndoableOperation,
  resolveCheckedAgainChildren,
  restoreOperation,
  runUndoBury,
  runUndoPause,
  type StudyRow,
} from './undo-engine';

export interface ReviewSessionState {
  id: string;
  mode: 'cards';
  folderId: string | null;
  queue: string[];
  current: string | null;
  token: string;
  completed: number;
  history: string[];
  submitted: Set<string>;
  shownAt: number;
  postponed: number;
  dayStart: number;
}

export type ReviewSubmission = { sessionId: string; token: string; revision: number };

export interface ReviewSessionEnv {
  store: StudyStore;
  pool: DeckSchedulerPool;
  cacheHub: StudyCacheHub;
  lifecycle: StudyLifecycle;
  analytics: StudyAnalytics;
  now: () => number;
}

export class ReviewSessionMachine {
  private session: ReviewSessionState | null = null;
  private lastGraded: { id: string; at: number } | null = null;

  constructor(private readonly env: ReviewSessionEnv) {}

  getSession(): ReviewSessionState | null {
    return this.session;
  }

  clearQueue(): void {
    if (this.session) this.session.queue = [];
  }

  dropIfOrphan(): void {
    if (!this.session?.folderId) return;
    if (!this.env.pool.getProfiles().folders.has(this.session.folderId)) {
      this.session = null;
    }
  }

  learnAheadMs(): number {
    const minutes = Number(this.env.pool.getSettings().learnAheadMinutes ?? 20);
    return Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0;
  }

  stop(): boolean {
    this.session = null;
    return true;
  }

  startAll(): StudySnapshot {
    return this.startSession(null);
  }

  startDeck(folderId: string): StudySnapshot {
    if (typeof folderId !== 'string' || !this.env.pool.getProfiles().folders.has(folderId)) {
      throw Error(t('牌组不存在。'));
    }
    return this.startSession(folderId);
  }

  startFiltered(filter: FilteredClozeFilter = {}): StudySnapshot {
    const now = this.env.now();
    const queue = buildFilteredQueue(this.env.store, filter, now);
    this.session = {
      id: randomUUID(),
      mode: 'cards',
      folderId: null,
      queue: queue.slice(1),
      current: queue[0] ?? null,
      token: queue[0] ? randomUUID() : '',
      completed: 0,
      history: [],
      submitted: new Set(),
      shownAt: now,
      postponed: 0,
      dayStart: dayStartMs(now, this.env.pool.getSettings().dayStartHour),
    };
    return this.snapshotSession(this.session);
  }

  private startSession(folderId: string | null): StudySnapshot {
    const now = this.env.now();
    const session: ReviewSessionState = {
      id: randomUUID(),
      mode: 'cards',
      folderId,
      queue: [],
      current: null,
      token: '',
      completed: 0,
      history: [],
      submitted: new Set(),
      shownAt: now,
      postponed: 0,
      dayStart: dayStartMs(now, this.env.pool.getSettings().dayStartHour),
    };
    this.session = session;
    this.next(session);
    return this.snapshotSession(session);
  }

  refresh(): StudySnapshot | null {
    return this.session ? this.refreshSession(this.session) : null;
  }

  refreshIfActive(sessionId: string): StudySnapshot | null {
    return this.session?.id === sessionId ? this.refreshSession(this.session) : null;
  }

  snapshot(): StudySnapshot {
    const session = this.session;
    if (!session) throw Error(t('当前没有进入复习。'));
    return this.snapshotSession(session);
  }

  focus(id: string): StudySnapshot {
    const session = this.session;
    if (!session) throw Error(t('当前没有进入复习。'));
    const node = this.env.store.repository.getNode(id);
    if (!node || node.kind === 'folder') return this.snapshotSession(session);
    this.env.lifecycle.register(id);
    session.queue = session.queue.filter(queued => queued !== id);
    session.current = id;
    session.token = randomUUID();
    session.shownAt = this.env.now();
    return this.snapshotSession(session);
  }

  private ensureSessionDay(session: ReviewSessionState): void {
    const now = this.env.now();
    const today = dayStartMs(now, this.env.pool.getSettings().dayStartHour);
    if (session.dayStart === today) return;
    session.dayStart = today;
    session.queue = [];
    if (this.env.cacheHub.counts.shouldCleanupBuried(now, this.env.pool.getSettings().dayStartHour)) {
      this.env.lifecycle.cleanupExpiredBuriedTags(now);
    }
    this.env.cacheHub.invalidate();
  }

  private matchesMode(node: Material, session: ReviewSessionState, row?: StudyRow | null): boolean {
    if (node.kind !== 'cloze') return false;
    if (!session.folderId) return true;
    const scopeId = isReviewDeckId(session.folderId)
      ? typeof row?.review_deck_id === 'string'
        ? row.review_deck_id
        : null
      : node.folderId;
    const folders = this.env.pool.getProfiles().folders;
    for (let id = scopeId; id; id = folders.get(id)?.parentId ?? null) {
      if (id === session.folderId) return folders.has(id);
    }
    return false;
  }

  private quotaContext(session?: ReviewSessionState): QuotaContext {
    return this.env.analytics.quotaContext(() => session ?? this.session ?? { mode: 'cards', folderId: null });
  }

  private queueContext(session: ReviewSessionState): QueueContext {
    return {
      ...this.quotaContext(session),
      blockedJson: () => this.env.cacheHub.blockedJson(),
      card: row => parseReviewCardState(String(row.algorithm_version), String(row.state)),
      deckScheduler: id => this.env.pool.schedulerForDeck(id),
    };
  }

  private gradeContext(): GradeContext {
    return {
      store: this.env.store,
      pool: this.env.pool,
    };
  }

  private refreshSession(session: ReviewSessionState): StudySnapshot {
    this.ensureSessionDay(session);
    if (session.current) {
      const node = this.env.store.repository.getNode(session.current);
      const row = node ? (this.env.store.getRawReviewCardRow(node.id) as unknown as StudyRow | undefined) : null;
      const ready = node ? this.env.store.isNodeStudyReady(node.id) : false;
      const now = this.env.now();
      const stale = !!row && (Number(row.buried_until || 0) > now || Number(row.due_at) > now + this.learnAheadMs());
      const blocked = !!node && this.env.cacheHub.blockedIds().has(node.id);
      if (
        stale ||
        !node ||
        !this.matchesMode(node, session, row) ||
        !ready ||
        !row?.enabled ||
        blocked ||
        !this.env.analytics.hasQuotaFor(
          session,
          String(row.review_deck_id),
          Number(row.stage),
          Number(row.due_at),
          Number(row.day_learning || 0),
        )
      ) {
        session.current = null;
        session.queue = [];
      }
    }
    if (!session.current) this.next(session);
    return this.snapshotSession(session);
  }

  private next(session: ReviewSessionState): void {
    this.ensureSessionDay(session);
    const blocked = this.env.cacheHub.blocked();
    session.current = null;
    const now = this.env.now();
    const urgent = findUrgentLearningCloze(this.env.store, blocked.json, session.folderId, now);
    if (urgent) {
      session.current = urgent;
      session.token = randomUUID();
      session.shownAt = now;
      return;
    }
    queuePasses: for (let pass = 0; pass < 2; pass++) {
      if (!session.queue.length) {
        session.queue = buildReviewCandidates(this.queueContext(session));
        if (!session.queue.length) break queuePasses;
      }
      while (session.queue.length) {
        const id = session.queue.shift()!;
        const node = this.env.store.repository.getNode(id);
        const row = node ? (this.env.store.getRawReviewCardRow(node.id) as unknown as StudyRow | undefined) : null;
        const ready = node ? this.env.store.isNodeStudyReady(id) : false;
        const isBlocked = blocked.ids.has(id);
        if (
          node &&
          this.matchesMode(node, session, row) &&
          ready &&
          row?.enabled &&
          !isBlocked &&
          Number(row.buried_until || 0) <= now &&
          Number(row.due_at) <= now &&
          this.env.analytics.hasQuotaFor(
            session,
            String(row.review_deck_id),
            Number(row.stage),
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
    const lastId = this.lastGraded && now - this.lastGraded.at <= 10000 ? this.lastGraded.id : undefined;
    const ahead = findLearnAheadCloze(this.env.store, blocked.json, session.folderId, now, this.learnAheadMs(), lastId);
    if (ahead) {
      session.current = ahead;
      session.token = randomUUID();
      session.shownAt = now;
    }
  }

  private snapshotSession(session: ReviewSessionState): StudySnapshot {
    this.ensureSessionDay(session);
    const now = this.env.now();
    if (this.env.cacheHub.counts.shouldCleanupBuried(now, this.env.pool.getSettings().dayStartHour)) {
      this.env.lifecycle.cleanupExpiredBuriedTags(now);
    }
    const blocked = this.env.cacheHub.blocked();
    let item: StudyItem | null = null;
    if (session.current && !blocked.ids.has(session.current)) {
      const node = this.env.store.repository.getNode(session.current);
      const row = node ? (this.env.store.getRawReviewCardRow(node.id) as unknown as StudyRow | undefined) : null;
      if (node && row && this.matchesMode(node, session, row)) {
        const preview = this.env.pool.getProfiles()
          ? this.env.pool.getProfiles().resolve(String(row.review_deck_id)) &&
            this.previewGrades(node, row as GradeRow, now)
          : [];
        item = {
          id: node.id,
          token: session.token,
          kind: 'fsrs',
          isTest: true,
          title: node.title,
          state: row.stage === 0 ? 'new' : row.stage === 2 ? 'review' : 'learning',
          priority: 0,
          revision: Number(row.revision),
          preview,
        };
      }
    }
    const nextDueAt = nextReviewDueAt(this.env.store, blocked.json, session.folderId);
    const shown = computeReviewSessionCounts(
      this.quotaContext(session),
      this.env.analytics.statsContext(),
      session.folderId,
      blocked.json,
      this.learnAheadMs(),
    );
    const folderTitle = session.folderId
      ? (this.env.pool.getProfiles().folders.get(session.folderId)?.title ?? t('牌组'))
      : t('全部牌组');
    return {
      sessionId: session.id,
      folderId: session.folderId,
      folderTitle,
      mode: 'cards',
      item,
      completed: session.completed,
      canUndo: session.history.length > 0,
      nextDueAt,
      postponed: session.postponed,
      counts: shown,
    };
  }

  private previewGrades(node: Material, row: GradeRow, now: number) {
    return previewFsrsGrades(this.gradeContext(), { node, before: row, now }).map(({ scheduled }, idx) => ({
      rating: (idx + 1) as 1 | 2 | 3 | 4,
      dueAt: scheduled.dueAtMs,
      ...(scheduled.nextStage === 2 ? { days: scheduled.finalIntervalDays } : {}),
    }));
  }

  private currentSubmission(session: ReviewSessionState, input: ReviewSubmission) {
    if (session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    if (!session.current || input.token !== session.token) throw Error(t('这张卡片已经提交。'));
    const node = this.env.store.repository.getNode(session.current);
    const before = node ? (this.env.store.getRawReviewCardRow(node.id) as unknown as StudyRow | undefined) : null;
    if (!node || !this.matchesMode(node, session, before)) throw Error(t('卡片已删除、类型已改变或移出了当前牌组。'));
    if (this.env.cacheHub.blockedIds().has(node.id)) throw Error(t('先修卡尚未掌握，请刷新队列。'));
    if (!this.env.store.isNodeStudyReady(node.id)) throw Error(t('请先补全卡片内容，再继续。'));
    if (!before || before.revision !== input.revision || !before.enabled) throw Error(t('复习状态已改变，请刷新。'));
    return { node, before };
  }

  againDependents(input: ReviewSubmission): AgainChildCandidate[] {
    if (this.session?.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    const { node } = this.currentSubmission(this.session, input);
    const { listAgainCandidates } = require('./undo-engine') as typeof import('./undo-engine');
    return listAgainCandidates(this.env.store.repository, this.env.cacheHub.rawPrerequisites(node.id));
  }

  grade(
    input: ReviewSubmission & {
      rating?: 1 | 2 | 3 | 4;
      againChildren?: AgainChildSelection[];
    },
  ): StudySnapshot {
    const session = this.session;
    if (!session || session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    if (session.submitted.has(input.token)) return this.snapshotSession(session);
    const { node, before } = this.currentSubmission(session, input);
    if (
      !this.env.analytics.hasQuotaFor(
        session,
        String(before.review_deck_id),
        Number(before.stage),
        Number(before.due_at),
        Number(before.day_learning || 0),
      )
    ) {
      throw Error(t('已达到此牌组的每日上限，请刷新队列。'));
    }
    const now = this.env.now();
    const eventId = input.token;
    if (input.againChildren !== undefined && (input.rating !== 1 || !Array.isArray(input.againChildren))) {
      throw Error(t('请在父卡的重来操作中选择子卡。'));
    }
    try {
      this.env.store.repository.transaction(() => {
        const children = resolveCheckedAgainChildren(
          this.env.store.repository,
          this.env.cacheHub.rawPrerequisites(node.id),
          input.againChildren ?? [],
          n => this.env.store.getRawReviewCardRow(n.id) as unknown as StudyRow | undefined,
        );
        const beforeOperation = this.env.store.withOperationSnapshot(node.id, before) as StudyRow;
        if (![1, 2, 3, 4].includes(Number(input.rating))) throw Error(t('评价无效。'));
        applyFsrsGrade(this.gradeContext(), {
          node,
          before: before as GradeRow,
          rating: input.rating!,
          now,
          eventId,
          details: { durationMs: Math.max(0, Math.min(600000, now - session.shownAt)) },
        });
        for (const child of children) {
          const childEvent = randomUUID();
          const previous = this.env.store.withOperationSnapshot(child.node.id, child.before) as StudyRow;
          applyFsrsGrade(this.gradeContext(), {
            node: child.node,
            before: child.before as GradeRow,
            rating: 1,
            now,
            eventId: childEvent,
            details: { source: 'selected_child_again', parentEventId: eventId },
          });
          this.env.store.insertStudyOperation({
            nodeId: child.node.id,
            eventId: childEvent,
            sessionId: 'again-children:' + eventId,
            kind: 'fsrs',
            now,
            before: previous,
            after: this.env.store.getRawReviewCardRow(child.node.id)!,
          });
        }
        this.env.store.clearBuriedOnGrade(node.id, now);
        const buried = this.env.lifecycle.buryRelated(node, now);
        if (buried.length) beforeOperation._buried = buried;
        this.env.store.insertStudyOperation({
          nodeId: node.id,
          eventId,
          sessionId: session.id,
          kind: 'fsrs',
          now,
          before: beforeOperation,
          after: this.env.store.getRawReviewCardRow(node.id)!,
        });
      });
    } catch (error) {
      this.env.cacheHub.invalidate();
      throw error;
    }
    this.lastGraded = { id: node.id, at: now };
    session.submitted.add(eventId);
    session.history.push(eventId);
    session.completed++;
    this.env.cacheHub.invalidate();
    this.next(session);
    return this.snapshotSession(session);
  }

  recordForgotten(id: string): string {
    const node = this.env.store.repository.getNode(id);
    if (!node || node.kind !== 'cloze') throw Error(t('请选择检测卡。'));
    const eventId = randomUUID();
    const now = this.env.now();
    this.env.store.repository.transaction(() => {
      const before = this.env.store.getRawReviewCardRow(node.id) as unknown as StudyRow | undefined;
      const hasLastReview = Boolean(
        before && parseReviewCardState(String(before.algorithm_version), String(before.state)).lastReviewAt,
      );
      if (!before?.enabled || !this.env.store.isNodeStudyReady(id) || !hasLastReview) {
        throw Error(t('只有已复习且未暂停的检测卡可以记录遗忘。'));
      }
      const previous = this.env.store.withOperationSnapshot(id, before);
      applyFsrsGrade(this.gradeContext(), {
        node,
        before: before as GradeRow,
        rating: 1,
        now,
        eventId,
        details: { source: 'directory_forgotten' },
      });
      this.env.store.insertStudyOperation({
        nodeId: id,
        eventId,
        sessionId: 'directory-forgotten',
        kind: 'fsrs',
        now,
        before: previous,
        after: this.env.store.getRawReviewCardRow(node.id)!,
      });
    });
    this.clearQueue();
    this.env.cacheHub.invalidate();
    return eventId;
  }

  buryActive(input: ReviewSubmission): { change: BuryChange; study: StudySnapshot } {
    const session = this.session;
    if (!session || session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    const { node } = this.currentSubmission(session, input);
    const change = this.env.lifecycle.buryCard(node.id);
    session.queue = session.queue.filter(queued => queued !== node.id);
    if (session.current === node.id) session.current = null;
    this.env.cacheHub.invalidate();
    this.next(session);
    return { change, study: this.snapshotSession(session) };
  }

  pauseActive(input: ReviewSubmission) {
    const session = this.session;
    if (!session || session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    const { node } = this.currentSubmission(session, input);
    const change = this.env.lifecycle.setEnabled(node.id, false);
    this.next(session);
    return { change, study: this.snapshotSession(session) };
  }

  undoPause(change: { id: string; before: Schedule; after: Schedule } | null): StudySnapshot | null {
    const session = this.session;
    if (!change) return session ? this.snapshotSession(session) : null;
    const stale = runUndoPause(this.env.store.repository, this.env.now, change);
    this.env.cacheHub.invalidate();
    if (!session) return null;
    const result = this.focus(change.id);
    if (stale) (result as StudySnapshot & { pauseUndoStale?: boolean }).pauseUndoStale = true;
    return result;
  }

  undoBury(change: BuryChange): StudySnapshot | null {
    const { id } = change;
    runUndoBury(this.env.store.repository, this.env.now, change);
    this.env.cacheHub.invalidate();
    const session = this.session;
    if (!session) return null;
    const next = session.current === id ? null : session.current;
    session.queue = session.queue.filter(queued => queued !== id && queued !== next);
    if (next) session.queue.unshift(next);
    session.current = id;
    session.token = randomUUID();
    session.shownAt = this.env.now();
    return this.refreshSession(session);
  }

  applyUndo(event: StudyRow, sessionId?: string): StudySnapshot | null {
    if (sessionId && event.session_id !== sessionId) throw Error(t('复习会话已改变。'));
    const eventId = String(event.event_id);
    const nodeId = String(event.node_id);
    const now = this.env.now();
    this.env.store.repository.transaction(() => {
      const children = childOperations(this.env.store.repository, eventId);
      if (children.some(child => child.undone_at !== null)) throw Error(t('这批重来已被部分撤销。'));
      restoreOperation(this.env.store.repository, event, now);
      for (const child of children) restoreOperation(this.env.store.repository, child, now);
    });
    this.env.cacheHub.invalidate();
    const session = this.session;
    if (!session) return null;
    if (session.id !== event.session_id) session.queue = [];
    const index = session.history.indexOf(eventId);
    if (index >= 0) {
      session.history.splice(index, 1);
      session.completed--;
    }
    const node = this.env.store.repository.getNode(nodeId);
    const row = node ? (this.env.store.getRawReviewCardRow(node.id) as unknown as StudyRow | undefined) : null;
    if (node && this.matchesMode(node, session, row) && !this.env.cacheHub.blockedIds().has(nodeId)) {
      session.current = nodeId;
      session.token = randomUUID();
      return this.snapshotSession(session);
    }
    return this.refreshSession(session);
  }

  findUndoable(requestedId: string): StudyRow | undefined {
    return findUndoableOperation(this.env.store.repository, requestedId);
  }
}
