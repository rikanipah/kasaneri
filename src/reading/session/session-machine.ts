/** 待办区阅读会话状态机，完全独立于检测卡 FSRS 复习并忽略先修锁。 */
import { randomUUID } from 'node:crypto';
import { t } from '../../core/i18n';
import {
  DEFAULT_REVIEW_DECK_ID,
  isReviewDeckId,
  type Material,
  type StudyItem,
  type StudySnapshot,
} from '../../core/model';
import { dayStartMs, studyDayInterval } from '../../core/study-day';
import type { StudyAnalytics } from '../../study/analytics';
import type { StudyCacheHub } from '../../study/cache-bus';
import type { DeckSchedulerPool } from '../../study/deck-scheduler';
import type { BuryChange, StudyLifecycle } from '../../study/lifecycle';
import { appendSyncOp, readSchedule, recordTagChange } from '../../sync/op-reducers';
import type { StudyStore } from '../../study/store';
import type { Schedule } from '../../sync/op-reducers';
import { applyReadingAction, type ReadingAction } from '../actions';
import { pushPriority, pushSchedule } from '../push';

export type ReadingRow = { [key: string]: unknown };

export interface ReadingSessionState {
  id: string;
  mode: 'reading';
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

export type ReadingSubmission = { sessionId: string; token: string; revision: number };

export interface ReadingSessionEnv {
  store: StudyStore;
  pool: DeckSchedulerPool;
  cacheHub: StudyCacheHub;
  lifecycle: StudyLifecycle;
  analytics: StudyAnalytics;
  now: () => number;
}

export class ReadingSessionMachine {
  private session: ReadingSessionState | null = null;

  constructor(private readonly env: ReadingSessionEnv) {}

  getSession(): ReadingSessionState | null {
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

  stop(): boolean {
    this.session = null;
    return true;
  }

  start(folderId: string | null = null): StudySnapshot {
    if (
      folderId !== null &&
      (typeof folderId !== 'string' || !this.env.pool.getProfiles().folders.has(folderId) || isReviewDeckId(folderId))
    ) {
      throw Error(t('牌组不存在。'));
    }
    const now = this.env.now();
    const session: ReadingSessionState = {
      id: randomUUID(),
      mode: 'reading',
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

  unqueue(id: string): StudySnapshot {
    const session = this.session;
    if (!session) throw Error(t('当前没有进入复习。'));
    const displaced = session.current;
    session.queue = session.queue.filter(queued => queued !== id);
    if (displaced && displaced !== id) session.queue.unshift(displaced);
    session.current = id;
    session.submitted.delete(session.token);
    this.env.cacheHub.invalidate();
    return this.snapshotSession(session);
  }

  private ensureSessionDay(session: ReadingSessionState): void {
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

  private matchesMode(node: Material, session: ReadingSessionState): boolean {
    if (node.kind === 'folder' || (node.kind === 'cloze' && this.env.store.isReviewCardEnabled(node.id))) return false;
    if (!session.folderId) return true;
    const folders = this.env.pool.getProfiles().folders;
    for (let id = node.folderId; id; id = folders.get(id)?.parentId ?? null) {
      if (id === session.folderId) return folders.has(id);
    }
    return false;
  }

  private learnAheadMs(): number {
    const minutes = Number(this.env.pool.getSettings().learnAheadMinutes ?? 20);
    return Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0;
  }

  private refreshSession(session: ReadingSessionState): StudySnapshot {
    this.ensureSessionDay(session);
    if (session.current) {
      const node = this.env.store.repository.getNode(session.current);
      const row = node ? (this.env.store.getRawReadingStateRow(node.id) as unknown as ReadingRow | undefined) : null;
      const ready = node ? this.env.store.isNodePushReady(node.id) : false;
      const now = this.env.now();
      const stale = !!row && (Number(row.buried_until || 0) > now || Number(row.due_at) > now + this.learnAheadMs());
      if (
        stale ||
        !node ||
        !this.matchesMode(node, session) ||
        !ready ||
        !row?.enabled ||
        !this.env.analytics.hasQuotaFor(session, node.folderId, 1, Number(row.due_at), 0)
      ) {
        session.current = null;
        session.queue = [];
      }
    }
    if (!session.current) this.next(session);
    return this.snapshotSession(session);
  }

  private next(session: ReadingSessionState): void {
    this.ensureSessionDay(session);
    session.current = null;
    const now = this.env.now();
    queuePasses: for (let pass = 0; pass < 2; pass++) {
      if (!session.queue.length) {
        session.queue = this.env.analytics.readingCandidates(session.folderId);
        if (!session.queue.length) break queuePasses;
      }
      while (session.queue.length) {
        const id = session.queue.shift()!;
        const node = this.env.store.repository.getNode(id);
        const row = node ? (this.env.store.getRawReadingStateRow(node.id) as unknown as ReadingRow | undefined) : null;
        const ready = node ? this.env.store.isNodePushReady(id) : false;
        if (
          node &&
          this.matchesMode(node, session) &&
          ready &&
          row?.enabled &&
          Number(row.buried_until || 0) <= now &&
          Number(row.due_at) <= now &&
          this.env.analytics.hasQuotaFor(session, node.folderId, 1, Number(row.due_at), 0)
        ) {
          session.current = id;
          session.token = randomUUID();
          session.shownAt = now;
          return;
        }
      }
    }
  }

  private pushContext() {
    const repository = this.env.store.repository;
    return {
      repository,
      settings: this.env.pool.getSettings(),
      sync: {
        appendReadingOp: (eventId: string) => appendSyncOp(repository, 'reading', eventId),
        readSchedule: (id: string) => readSchedule(repository, id),
        recordTagChange: (
          id: string,
          at: number,
          before: NonNullable<ReturnType<typeof readSchedule>>,
          after: NonNullable<ReturnType<typeof readSchedule>>,
        ) => recordTagChange(repository, id, at, before, after),
      },
    };
  }

  private snapshotSession(session: ReadingSessionState): StudySnapshot {
    this.ensureSessionDay(session);
    const now = this.env.now();
    if (this.env.cacheHub.counts.shouldCleanupBuried(now, this.env.pool.getSettings().dayStartHour)) {
      this.env.lifecycle.cleanupExpiredBuriedTags(now);
    }
    let item: StudyItem | null = null;
    if (session.current) {
      const node = this.env.store.repository.getNode(session.current);
      const row = node ? (this.env.store.getRawReadingStateRow(node.id) as unknown as ReadingRow | undefined) : null;
      if (node && row && this.matchesMode(node, session)) {
        const pushCtx = this.pushContext();
        const readPreview = pushSchedule(pushCtx, node.id, row, 'read', now);
        const laterPreview = pushSchedule(pushCtx, node.id, row, 'later', now);
        item = {
          id: node.id,
          token: session.token,
          kind: 'reading',
          isTest: node.kind === 'cloze',
          title: node.title,
          state: row.reps === 0 ? 'new' : 'review',
          priority: pushPriority(pushCtx, node.id),
          revision: Number(row.revision),
          preview: [],
          pushPreview: {
            read: readPreview.dueAt,
            later: laterPreview.dueAt,
            readDays:
              readPreview.interval >= 86400000
                ? studyDayInterval(now, readPreview.dueAt, this.env.pool.getSettings().dayStartHour)
                : undefined,
            laterDays: studyDayInterval(now, laterPreview.dueAt, this.env.pool.getSettings().dayStartHour),
          },
        };
      }
    }
    const nextDueAt = this.env.store.nextReadingDueAt(session.folderId);
    const counts = this.env.analytics.readingSessionCounts(session.folderId);
    const folderTitle = session.folderId
      ? (this.env.pool.getProfiles().folders.get(session.folderId)?.title ?? t('牌组'))
      : t('全部待办');
    return {
      sessionId: session.id,
      folderId: session.folderId,
      folderTitle,
      mode: 'reading',
      item,
      completed: session.completed,
      canUndo: session.history.length > 0,
      nextDueAt,
      postponed: session.postponed,
      counts,
    };
  }

  private currentSubmission(session: ReadingSessionState, input: ReadingSubmission) {
    if (session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    if (!session.current || input.token !== session.token) throw Error(t('这张卡片已经提交。'));
    const node = this.env.store.repository.getNode(session.current);
    const before = node ? (this.env.store.getRawReadingStateRow(node.id) as unknown as ReadingRow | undefined) : null;
    if (!node || !this.matchesMode(node, session)) throw Error(t('卡片已删除、类型已改变或移出了当前牌组。'));
    if (!this.env.store.isNodePushReady(node.id)) throw Error(t('请先补全卡片内容，再继续。'));
    if (!before || before.revision !== input.revision || !before.enabled) throw Error(t('复习状态已改变，请刷新。'));
    return { node, before };
  }

  submitAction(
    input: ReadingSubmission & {
      action?: 'read' | 'later' | 'soon' | 'dismiss';
      position?: number;
    },
  ): StudySnapshot {
    const session = this.session;
    if (!session || session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    if (session.submitted.has(input.token)) return this.snapshotSession(session);
    const { node, before } = this.currentSubmission(session, input);
    if (!this.env.analytics.hasQuotaFor(session, node.folderId, 1, Number(before.due_at), 0)) {
      throw Error(t('已达到此牌组的每日上限，请刷新队列。'));
    }
    const now = this.env.now();
    const eventId = input.token;
    try {
      this.env.store.repository.transaction(() => {
        if (Number.isFinite(Number(input.position))) {
          this.env.store.updateReadingPosition(node.id, Number(input.position));
        }
        const beforeOperation = this.env.store.withOperationSnapshot(node.id, before);
        applyReadingAction(this.pushContext(), {
          node,
          before,
          action: input.action as ReadingAction,
          eventId,
          now,
        });
        if (input.action !== 'soon') {
          this.env.store.insertStudyOperation({
            nodeId: node.id,
            eventId,
            sessionId: session.id,
            kind: 'reading',
            now,
            before: beforeOperation,
            after: this.env.store.getRawReadingStateRow(node.id)!,
          });
        }
      });
    } catch (error) {
      this.env.cacheHub.invalidate();
      throw error;
    }
    session.submitted.add(eventId);
    if (input.action === 'soon') {
      session.queue.push(node.id);
    } else {
      session.history.push(eventId);
      if (input.action === 'later') session.postponed++;
      session.completed++;
    }
    this.env.cacheHub.invalidate();
    this.next(session);
    return this.snapshotSession(session);
  }

  setPriority(id: string, priority: number | null, reading?: ReadingSubmission & { position: number }) {
    if (priority !== null && (!Number.isInteger(priority) || priority < 0 || priority > 9)) {
      throw Error(t('优先级需要 0 到 9，或选择继承。'));
    }
    const session = reading ? this.session : this.session;
    if (reading) {
      if (!session || session.id !== reading.sessionId || session.current !== id) throw Error(t('复习会话已改变。'));
      const { node } = this.currentSubmission(session, reading);
      if (node.priority === priority) return this.snapshotSession(session);
    }
    this.env.store.repository.transaction(() => {
      if (!this.env.store.updateNodePriority(id, priority)) throw Error(t('项目已删除。'));
      if (reading) this.env.store.updateReadingPosition(id, reading.position);
    });
    if (!session) return;
    session.queue = reading ? this.env.analytics.readingCandidates(session.folderId) : [];
    if (!reading) return;
    if (session.queue[0] === id && session.queue.length > 1) {
      [session.queue[0], session.queue[1]] = [session.queue[1], session.queue[0]];
    }
    this.next(session);
    return this.snapshotSession(session);
  }

  enrollToReview(input: ReadingSubmission & { id: string; memoryMode: 'preserve' | 'new'; useDefaultDeck?: true }) {
    const session = this.session;
    if (!session || session.id !== input.sessionId || session.current !== input.id) {
      throw Error(t('复习会话已改变。'));
    }
    const { node } = this.currentSubmission(session, input);
    if (node.kind !== 'cloze') throw Error(t('请选择检测卡。'));
    const originalDeck = this.env.store.getReviewDeckId(node.id);
    const previousDeckId = input.useDefaultDeck && originalDeck !== DEFAULT_REVIEW_DECK_ID ? originalDeck : undefined;
    const change = this.env.store.repository.transaction(() => {
      if (previousDeckId) this.env.store.repository.zones.moveCards('review', [node.id], DEFAULT_REVIEW_DECK_ID);
      return this.env.lifecycle.setEnabled(node.id, true, input.memoryMode);
    });
    return { change, study: this.refreshSession(session), ...(previousDeckId ? { previousDeckId } : {}) };
  }

  undoEnrollment(
    change: Parameters<StudyLifecycle['restoreEnabledBatch']>[0][number],
    sessionId?: string,
    previousDeckId?: string,
  ): StudySnapshot | null {
    if (
      this.env.store.repository.getNode(change.id)?.kind !== 'cloze' ||
      (previousDeckId && this.env.store.getReviewDeckId(change.id) !== DEFAULT_REVIEW_DECK_ID)
    ) {
      throw Error(t('卡片的排程已变化，无法撤销。'));
    }
    this.env.store.repository.transaction(() => {
      this.env.lifecycle.restoreEnabledBatch([change], true);
      if (previousDeckId) this.env.store.repository.zones.moveCards('review', [change.id], previousDeckId);
    });
    const session = sessionId && this.session?.id === sessionId ? this.session : null;
    if (!session) return null;
    if (this.env.analytics.readingCandidates(session.folderId).includes(change.id)) return this.focus(change.id);
    return this.refreshSession(session);
  }

  buryActive(input: ReadingSubmission): { change: BuryChange; study: StudySnapshot } {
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

  pauseActive(input: ReadingSubmission) {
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
    const stale = this.env.store.undoPauseSchedule(this.env.now, change);
    this.env.cacheHub.invalidate();
    if (!session) return null;
    const result = this.focus(change.id);
    if (stale) (result as StudySnapshot & { pauseUndoStale?: boolean }).pauseUndoStale = true;
    return result;
  }

  undoBury(change: BuryChange): StudySnapshot | null {
    const { id } = change;
    this.env.store.undoBurySchedule(this.env.now, change, t('卡片的排程已变化，无法撤销。'));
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

  applyUndo(eventId: string, nodeId: string, eventSessionId: string, restore: () => void): StudySnapshot | null {
    this.env.store.repository.transaction(() => {
      restore();
    });
    this.env.cacheHub.invalidate();
    const session = this.session;
    if (!session) return null;
    if (session.id !== eventSessionId) session.queue = [];
    const index = session.history.indexOf(eventId);
    if (index >= 0) {
      session.history.splice(index, 1);
      session.completed--;
    }
    const node = this.env.store.repository.getNode(nodeId);
    if (node && this.matchesMode(node, session)) {
      session.current = nodeId;
      session.token = randomUUID();
      return this.snapshotSession(session);
    }
    return this.refreshSession(session);
  }
}
