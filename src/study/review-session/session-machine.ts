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
import { type QuotaContext } from '../analytics';
import { type GradeContext, type GradeRow, parseReviewCardState, previewFsrsGrades } from '../deck-scheduler';
import type { BuryChange } from '../lifecycle';
import type { QueueContext } from '../queue';
import type { FilteredClozeFilter, StudyOperationRow } from '../store';
import {
  buildFilteredQueue,
  buildReviewCandidates,
  computeReviewSessionCounts,
  findLearnAheadCloze,
  findUrgentLearningCloze,
  nextReviewDueAt,
} from './queue-planner';
import { findUndoableOperation, type StudyRow } from './undo-engine';
import {
  applyUndoOp,
  buryActiveOp,
  gradeOp,
  pauseActiveOp,
  recordForgottenOp,
  type ReviewSessionLifecycleHost,
  undoBuryOp,
  undoPauseOp,
} from './session-lifecycle';

import type { ReadonlyReviewSessionView, ReviewSessionEnv, ReviewSessionState, ReviewSubmission } from './types';
import { shortTarget } from './short-term';

export type { ReadonlyReviewSessionView, ReviewSessionEnv, ReviewSessionState, ReviewSubmission };

export class ReviewSessionMachine {
  private session: ReviewSessionState | null = null;
  private lastGraded: { id: string; at: number } | null = null;

  constructor(private readonly env: ReviewSessionEnv) {
    env.cacheHub.bus.subscribe(['queue', 'dependencies', 'hierarchy', 'settings'], () => this.clearQueue());
  }

  getSession(): ReadonlyReviewSessionView | null {
    return this.session;
  }

  clearQueue(): void {
    if (this.session) this.session.queue = [];
  }

  evictCard(id: string, autoRefresh: boolean): void {
    const s = this.session;
    if (!s) return;
    s.queue = s.queue.filter(q => q !== id);
    if (s.current === id) {
      s.current = null;
      if (autoRefresh) this.refresh();
    }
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
    const target = shortTarget(this.env, session);
    if (target && target.id !== id) return this.snapshotSession(session);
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
      settings: this.env.pool.getSettings(),
      profiles: this.env.pool.getProfiles(),
      now: () => this.env.now(),
      active: () => session,
      repository: this.env.store.repository,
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
      const row = node ? this.env.store.getRawReviewCardRow(node.id) : null;
      const now = this.env.now();
      const stale = !!row && (Number(row.buried_until || 0) > now || Number(row.due_at) > now + this.learnAheadMs());
      const target = shortTarget(this.env, session);
      const blocked = target ? target.id !== node?.id : !!node && this.env.cacheHub.blockedIds().has(node.id);
      if (
        stale ||
        !node ||
        (!target && !this.matchesMode(node, session, row)) ||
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
    const target = shortTarget(this.env, session);
    if (target) {
      const { id, row } = target;
      if (
        row.due_at <= now + this.learnAheadMs() &&
        this.env.analytics.hasQuotaFor(session, row.review_deck_id, row.stage, row.due_at, row.day_learning)
      ) {
        session.current = id;
        session.token = randomUUID();
        session.shownAt = now;
      }
      return;
    }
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
        const row = node ? this.env.store.getRawReviewCardRow(node.id) : null;
        const isBlocked = blocked.ids.has(id);
        if (
          node &&
          this.matchesMode(node, session, row) &&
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
    const target = shortTarget(this.env, session);
    if (session.current && (target ? target.id === session.current : !blocked.ids.has(session.current))) {
      const node = this.env.store.repository.getNode(session.current);
      const row = node ? this.env.store.getRawReviewCardRow(node.id) : null;
      if (node && row && (target || this.matchesMode(node, session, row))) {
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
    const nextDueAt = target?.row.due_at ?? nextReviewDueAt(this.env.store, blocked.json, session.folderId);
    const shown = computeReviewSessionCounts(
      this.quotaContext(session),
      this.env.analytics.statsContext(),
      this.env.cacheHub.counts,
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
    const member = this.session?.wholeShortTerm?.members.get(node.id);
    return previewFsrsGrades(
      { pool: this.env.pool },
      { node, before: row, now, repeatState: member?.returnState },
      member?.state,
    ).map(({ scheduled }, idx) => ({
      rating: (idx + 1) as 1 | 2 | 3 | 4,
      dueAt: scheduled.dueAtMs,
      ...(scheduled.nextStage === 2 ? { days: scheduled.finalIntervalDays } : {}),
    }));
  }

  private currentSubmission(session: ReviewSessionState, input: ReviewSubmission) {
    if (session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    if (!session.current || input.token !== session.token) throw Error(t('这张卡片已经提交。'));
    const node = this.env.store.repository.getNode(session.current);
    const before = node ? this.env.store.getRawReviewCardRow(node.id) : null;
    const target = shortTarget(this.env, session);
    if (!node || (!target && !this.matchesMode(node, session, before)))
      throw Error(t('卡片已删除、类型已改变或移出了当前牌组。'));
    if (target ? target.id !== node.id : this.env.cacheHub.blockedIds().has(node.id))
      throw Error(t('先修卡尚未掌握，请刷新队列。'));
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
    return gradeOp(this.lifecycleHost(), input);
  }

  private lifecycleHost(): ReviewSessionLifecycleHost {
    return {
      env: this.env,
      getSession: () => this.session,
      clearQueue: () => this.clearQueue(),
      focus: id => this.focus(id),
      next: session => this.next(session),
      snapshotSession: session => this.snapshotSession(session),
      refreshSession: session => this.refreshSession(session),
      currentSubmission: (session, input) => this.currentSubmission(session, input),
      gradeContext: () => this.gradeContext(),
      matchesMode: (node, session, row) => this.matchesMode(node, session, row),
      setLastGraded: (id, at) => {
        this.lastGraded = { id, at };
      },
    };
  }

  recordForgotten(id: string): string {
    return recordForgottenOp(this.lifecycleHost(), id);
  }

  buryActive(input: ReviewSubmission): { change: BuryChange; study: StudySnapshot } {
    return buryActiveOp(this.lifecycleHost(), input);
  }

  pauseActive(input: ReviewSubmission) {
    return pauseActiveOp(this.lifecycleHost(), input);
  }

  undoPause(change: { id: string; before: Schedule; after: Schedule } | null): StudySnapshot | null {
    return undoPauseOp(this.lifecycleHost(), change);
  }

  undoBury(change: BuryChange): StudySnapshot | null {
    return undoBuryOp(this.lifecycleHost(), change);
  }

  applyUndo(event: StudyOperationRow, sessionId?: string): StudySnapshot | null {
    return applyUndoOp(this.lifecycleHost(), event, sessionId);
  }

  findUndoable(requestedId: string): StudyOperationRow | undefined {
    return findUndoableOperation(this.env.store.repository, requestedId);
  }
}
