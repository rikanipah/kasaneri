/** 待办区阅读会话状态机，完全独立于检测卡 FSRS 复习并忽略先修锁。 */
import { randomUUID } from 'node:crypto';
import { t } from '../../core/i18n';
import {
  isReviewDeckId,
  type Material,
  type PriorityEvent,
  type StudyItem,
  type StudySnapshot,
} from '../../core/model';
import { dayStartMs, studyDayInterval } from '../../core/study-day';
import type { ReadingAction } from '../actions';
import { sessionPushContext, savePriority, reorderQueue, writeReadingAction, gradeFromTree } from './session-push';
import { priorityInput } from './priority-input';
import { pushPriority, pushSchedule } from '../push';
import type {
  ReadingRow,
  ReadingScheduleChange,
  ReadingSessionPort,
  ReadingSessionState,
  ReadingSubmission,
  ReadonlyReadingSessionView,
} from './types';
import { type ReadingCredential, verifyCard } from './verify-card';

export type * from './types';

export class ReadingSessionMachine {
  private session: ReadingSessionState | null = null;

  constructor(private readonly env: ReadingSessionPort) {
    env.queue.subscribeInvalidation?.(() => this.clearQueue());
  }

  getSession(): ReadonlyReadingSessionView | null {
    return this.session;
  }

  clearQueue(): void {
    if (this.session) this.session.queue = [];
  }

  evictCard(id: string, autoRefresh: boolean): void {
    const s = this.session;
    if (!s) return;
    s.deferred.delete(id);
    s.queue = s.queue.filter(q => q !== id);
    if (s.current === id) {
      s.current = null;
      if (autoRefresh) this.refresh();
    }
  }

  dropIfOrphan(): void {
    if (!this.session?.folderId) return;
    if (!this.env.folders.has(this.session.folderId)) {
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
      (typeof folderId !== 'string' || !this.env.folders.has(folderId) || isReviewDeckId(folderId))
    ) {
      throw Error(t('牌组不存在。'));
    }
    const now = this.env.now();
    const session: ReadingSessionState = {
      id: randomUUID(),
      mode: 'reading',
      folderId,
      queue: [],
      deferred: new Set(),
      current: null,
      source: 'push',
      token: '',
      completed: 0,
      history: [],
      submitted: new Set(),
      shownAt: now,
      dayStart: dayStartMs(now, this.env.settings().dayStartHour),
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

  focus(id: string, source: 'tree' | 'push' = 'tree'): StudySnapshot {
    const session = this.session;
    if (!session) throw Error(t('当前没有进入复习。'));
    const node = this.env.store.repository.getNode(id);
    if (!node || node.kind === 'folder') return this.snapshotSession(session);
    this.env.lifecycle.register(id);
    session.queue = session.queue.filter(queued => queued !== id);
    session.current = id;
    session.source = source;
    session.token = randomUUID();
    session.shownAt = this.env.now();
    return this.snapshotSession(session);
  }

  unqueue(id: string, sessionId?: string): StudySnapshot {
    const session = this.session;
    if (!session) throw Error(t('当前没有进入复习。'));
    if ((sessionId !== undefined && session.id !== sessionId) || !session.deferred.has(id))
      throw Error(t('复习会话已改变。'));
    const node = this.env.store.repository.getNode(id);
    const row = node && this.env.store.getRawReadingStateRow(id);
    const now = this.env.now();
    if (
      !node ||
      !this.matchesMode(node, session) ||
      !row?.enabled ||
      Number(row.buried_until || 0) > now ||
      Number(row.due_at) > now ||
      !this.env.queue.hasReadingQuota(session, node.folderId, Number(row.due_at))
    )
      throw Error(t('卡片的排程已变化，无法撤销。'));
    const displaced = session.current;
    session.deferred.delete(id);
    session.queue = session.queue.filter(queued => queued !== id);
    if (displaced && displaced !== id) session.queue.unshift(displaced);
    session.current = id;
    session.source = 'push';
    session.token = randomUUID();
    session.shownAt = this.env.now();
    this.env.queue.invalidate();
    return this.snapshotSession(session);
  }

  private ensureSessionDay(session: ReadingSessionState): void {
    const now = this.env.now();
    const today = dayStartMs(now, this.env.settings().dayStartHour);
    if (session.dayStart === today) return;
    session.dayStart = today;
    session.queue = [];
    if (this.env.queue.shouldCleanupBuried(now, this.env.settings().dayStartHour)) {
      this.env.lifecycle.cleanupExpiredBuriedTags(now);
    }
    this.env.queue.invalidate();
  }

  private matchesMode(node: Material, session: ReadingSessionState): boolean {
    if (node.kind === 'folder' || (node.kind === 'cloze' && this.env.store.isReviewCardEnabled(node.id))) return false;
    if (!session.folderId) return true;
    return this.env.folders.inSubtree(node.folderId, session.folderId);
  }

  private learnAheadMs(): number {
    const minutes = Number(this.env.settings().learnAheadMinutes ?? 20);
    return Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0;
  }

  verifyActiveCard = (sourceId: string, c: ReadingCredential): void => verifyCard(this.session, sourceId, c);

  private refreshSession(session: ReadingSessionState): StudySnapshot {
    this.ensureSessionDay(session);
    if (session.current) {
      const node = this.env.store.repository.getNode(session.current);
      const row = node ? this.env.store.getRawReadingStateRow(node.id) : null;
      const now = this.env.now();
      const pending = !!node && this.env.store.repository.reading.isPendingExcerptGrade(node.id);
      const keep =
        !!node &&
        !!row?.enabled &&
        this.matchesMode(node, session) &&
        this.env.store.isNodePushReady(node.id) &&
        Number(row.buried_until || 0) <= now &&
        (pending || Number(row.due_at) <= now + this.learnAheadMs()) &&
        (pending ||
          session.source === 'tree' ||
          this.env.queue.hasReadingQuota(session, node.folderId, Number(row.due_at)));
      if (!keep) {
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
    const ranked = this.env.store.repository.ascendingTodoPriority;
    if (ranked) session.queue = [];
    queuePasses: for (let pass = 0; pass < 2; pass++) {
      if (!session.queue.length) {
        session.queue = this.env.queue.candidates(session.folderId, ranked ? session.deferred : undefined);
        if (!session.queue.length) break queuePasses;
      }
      while (session.queue.length) {
        const id = session.queue.shift()!;
        const node = this.env.store.repository.getNode(id);
        const row = node ? this.env.store.getRawReadingStateRow(node.id) : null;
        if (
          node &&
          this.matchesMode(node, session) &&
          row?.enabled &&
          Number(row.buried_until || 0) <= now &&
          Number(row.due_at) <= now &&
          this.env.queue.hasReadingQuota(session, node.folderId, Number(row.due_at))
        ) {
          session.current = id;
          session.source = 'push';
          session.token = randomUUID();
          session.shownAt = now;
          return;
        }
      }
    }
  }

  private snapshotSession(session: ReadingSessionState): StudySnapshot {
    this.ensureSessionDay(session);
    const now = this.env.now();
    if (this.env.queue.shouldCleanupBuried(now, this.env.settings().dayStartHour)) {
      this.env.lifecycle.cleanupExpiredBuriedTags(now);
    }
    let item: StudyItem | null = null;
    if (session.current) {
      const node = this.env.store.repository.getNode(session.current);
      const row = node ? this.env.store.getRawReadingStateRow(node.id) : null;
      if (node && row && this.matchesMode(node, session)) {
        const pushCtx = sessionPushContext(this.env);
        const readPreview = pushSchedule(pushCtx, node.id, row, 'read', now);
        const laterPreview = pushSchedule(pushCtx, node.id, row, 'later', now);
        const dismissed = !row.enabled && this.env.store.isReadingDismissed(node.id);
        item = {
          id: node.id,
          token: session.token,
          kind: 'reading',
          isTest: node.kind === 'cloze',
          ...(dismissed ? { dismissed: true } : {}),
          title: node.title,
          state: row.reps === 0 ? 'new' : 'review',
          ...(pushCtx.repository.ascendingTodoPriority ? { ascendingTodoPriority: true } : {}),
          priority: pushPriority(pushCtx, node.id),
          revision: Number(row.revision),
          preview: [],
          pushPreview: {
            read: readPreview.dueAt,
            later: laterPreview.dueAt,
            readDays:
              this.env.store.repository.ascendingTodoPriority || readPreview.interval >= 86400000
                ? studyDayInterval(now, readPreview.dueAt, this.env.settings().dayStartHour)
                : undefined,
            laterDays: studyDayInterval(now, laterPreview.dueAt, this.env.settings().dayStartHour),
          },
        };
      }
    }
    const nextDueAt = this.env.store.nextReadingDueAt(session.folderId);
    const counts = this.env.queue.sessionCounts(session.folderId);
    const folderTitle = session.folderId ? this.env.folders.title(session.folderId) : t('全部待办');
    return {
      sessionId: session.id,
      folderId: session.folderId,
      folderTitle,
      mode: 'reading',
      item,
      completed: session.completed,
      canUndo: session.history.length > 0,
      nextDueAt,
      // 兼容旧快照的自动延后计数；手动「稍后」只计入操作历史和已处理数。
      postponed: 0,
      counts,
    };
  }

  private currentSubmission(session: ReadingSessionState, input: ReadingSubmission) {
    if (session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    if (!session.current || input.token !== session.token) throw Error(t('这张卡片已经提交。'));
    const node = this.env.store.repository.getNode(session.current);
    const before = node ? this.env.store.getRawReadingStateRow(node.id) : null;
    if (!node || !this.matchesMode(node, session)) throw Error(t('卡片已删除、类型已改变或移出了当前牌组。'));
    if (!before || before.revision !== input.revision || !before.enabled) throw Error(t('复习状态已改变，请刷新。'));
    return { node, before };
  }

  private commitReadingCounts(
    preStamp: string | null,
    now: number,
    folderId: string | null,
    before?: ReadingRow,
    after?: ReadingRow,
  ): void {
    const dayStart = dayStartMs(now, this.env.settings().dayStartHour);
    if (!this.env.queue.finishReadingMutation?.({ preStamp, now, dayStart, folderId, before, after })) {
      this.env.queue.invalidate();
    }
  }

  gradeTreeReading(input: Parameters<typeof gradeFromTree>[1]): string {
    const eventId = gradeFromTree(this.env, input);
    this.evictCard(input.id, false);
    this.env.queue.invalidate();
    return eventId;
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
    if (input.action === 'soon' && session.source === 'tree') return this.snapshotSession(session);
    if (input.action === 'soon' && this.env.store.repository.ascendingTodoPriority) {
      const [other] = this.env.queue.candidates(session.folderId, undefined, node.id);
      if (!other || other === node.id) return this.snapshotSession(session);
    }
    if (
      session.source !== 'tree' &&
      input.action !== 'soon' &&
      !this.env.queue.hasReadingQuota(session, node.folderId, Number(before.due_at))
    ) {
      throw Error(t('已达到此牌组的每日上限，请刷新队列。'));
    }
    const now = this.env.now();
    const eventId = input.token;
    const preStamp = this.env.queue.beginReadingMutation?.() ?? null;
    let afterRow: ReadingRow | undefined;
    try {
      this.env.store.repository.transaction(() => {
        afterRow = writeReadingAction(this.env, {
          node,
          before,
          action: input.action as ReadingAction,
          eventId,
          now,
          source: session.source,
          sessionId: session.id,
          position: input.position,
        });
      });
    } catch (error) {
      this.env.queue.invalidate();
      throw error;
    }
    session.submitted.add(eventId);
    if (input.action === 'soon') {
      session.deferred.delete(node.id);
      session.deferred.add(node.id);
      if (!this.env.store.repository.ascendingTodoPriority) session.queue.push(node.id);
    } else {
      session.deferred.delete(node.id);
      session.history.push(eventId);
      session.completed++;
    }
    this.commitReadingCounts(preStamp, now, node.folderId, before, afterRow);
    this.next(session);
    return this.snapshotSession(session);
  }

  setPriority(id: string, p: number | null, reading?: ReadingSubmission & { position: number }, event?: PriorityEvent) {
    const nextPriority = priorityInput(p, this.env.store.repository.ascendingTodoPriority);
    const session = this.session;
    if (reading) {
      if (!session || session.id !== reading.sessionId || session.current !== id) throw Error(t('复习会话已改变。'));
      const { node } = this.currentSubmission(session, reading);
      if (!event && node.priority === nextPriority) return this.snapshotSession(session);
    }
    savePriority(this.env, id, nextPriority, reading?.position, event);
    const advance = reorderQueue(this.env, session, reading ? id : null);
    if (!session || !reading) return;
    if (advance) this.next(session);
    return this.snapshotSession(session);
  }

  enrollToReview(input: ReadingSubmission & { id: string; memoryMode: 'preserve' | 'new'; useDefaultDeck?: true }) {
    const session = this.session;
    if (!session || session.id !== input.sessionId || session.current !== input.id) {
      throw Error(t('复习会话已改变。'));
    }
    const { node } = this.currentSubmission(session, input);
    if (node.kind !== 'cloze') throw Error(t('请选择检测卡。'));
    const change = this.env.lifecycle.setEnabled(node.id, true, input.memoryMode);
    return { change, study: this.refreshSession(session) };
  }

  undoEnrollment(change: ReadingScheduleChange, sessionId?: string, _previousDeckId?: string): StudySnapshot | null {
    if (this.env.store.repository.getNode(change.id)?.kind !== 'cloze') {
      throw Error(t('卡片的排程已变化，无法撤销。'));
    }
    this.env.lifecycle.restoreEnabledBatch([change], true);
    const session = sessionId && this.session?.id === sessionId ? this.session : null;
    if (!session) return null;
    if (this.env.queue.candidates(session.folderId).includes(change.id)) return this.focus(change.id, 'push');
    return this.refreshSession(session);
  }

  buryActive(input: ReadingSubmission): { change: ReadingScheduleChange; study: StudySnapshot } {
    const session = this.session;
    if (!session || session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    const { node } = this.currentSubmission(session, input);
    const change = this.env.lifecycle.buryCard(node.id);
    session.queue = session.queue.filter(queued => queued !== node.id);
    if (session.current === node.id) session.current = null;
    this.env.queue.invalidate();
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

  undoPause(change: ReadingScheduleChange | null): StudySnapshot | null {
    const session = this.session;
    if (!change) return session ? this.snapshotSession(session) : null;
    const stale = this.env.store.undoPauseSchedule(change);
    this.env.queue.invalidate();
    if (!session) return null;
    const result = this.focus(change.id, 'push');
    if (stale) (result as StudySnapshot & { pauseUndoStale?: boolean }).pauseUndoStale = true;
    return result;
  }

  undoBury(change: ReadingScheduleChange): StudySnapshot | null {
    const { id } = change;
    this.env.store.undoBurySchedule(change, t('卡片的排程已变化，无法撤销。'));
    this.env.queue.invalidate();
    const session = this.session;
    if (!session) return null;
    const next = session.current === id ? null : session.current;
    session.queue = session.queue.filter(queued => queued !== id && queued !== next);
    if (next) session.queue.unshift(next);
    session.source = 'push';
    session.current = id;
    session.token = randomUUID();
    session.shownAt = this.env.now();
    return this.refreshSession(session);
  }

  applyUndo(
    eventId: string,
    nodeId: string,
    eventSessionId: string,
    source: 'tree' | 'push',
    restore: () => void,
  ): StudySnapshot | null {
    const preStamp = this.env.queue.beginReadingMutation?.() ?? null;
    const before = this.env.store.getRawReadingStateRow(nodeId);
    this.env.store.repository.transaction(() => {
      restore();
    });
    const node = this.env.store.repository.getNode(nodeId);
    const after = this.env.store.getRawReadingStateRow(nodeId);
    this.commitReadingCounts(preStamp, this.env.now(), node?.folderId ?? null, before, after);
    const session = this.session;
    if (!session) return null;
    if (eventSessionId.startsWith('tree-reading:')) return null;
    if (session.id !== eventSessionId) session.queue = [];
    const index = session.history.indexOf(eventId);
    if (index >= 0) {
      session.history.splice(index, 1);
      session.completed--;
    }
    if (node && this.matchesMode(node, session)) {
      session.current = nodeId;
      session.source = source;
      session.shownAt = this.env.now();
      session.token = randomUUID();
      return this.snapshotSession(session);
    }
    return this.refreshSession(session);
  }
}
