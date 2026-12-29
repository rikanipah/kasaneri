/** 双区会话路由与跨模式生命周期协调器。 */
import { randomUUID } from 'node:crypto';
import { holdUndoEvents, setNodeTagFlag } from './store';
import { applyLaterRule } from './later';
import { bindClearReplayPool } from './clear-replay';
import { assertHoldBatchAllowed } from '../core/hold-guard';
import { t } from '../core/i18n';
import { isReviewDeckId, type StudySnapshot } from '../core/model';
import type { StudySettings } from '../core/settings';
import type { Repository } from '../core/model';
import { pushPriority } from '../reading/push';
import { type ReadingRow, ReadingSessionMachine, type ReadonlyReadingSessionView } from '../reading/session';
import { appendSyncOp, readSchedule, recordTagChange, recordPriorityHistory, type Schedule } from '../sync/op-reducers';
import { computeReviewDeckCounts, StudyAnalytics } from './analytics';
import { StudyCacheHub } from './cache-bus';
import { DeckSchedulerPool } from './deck-scheduler';
import { type BuryChange, StudyLifecycle } from './lifecycle';
import { type FilteredClozeFilter, StudyStore, hasHoldTag, inStudyTransaction, loadBalanceStamp } from './store';
import {
  buildNodeState,
  dispatchStudyUndo,
  ReviewSessionMachine,
  type ReviewSubmission,
  runSetCardTag,
} from './review-session';

export type StudyMode = 'cards' | 'reading';

export interface ReadingMachinePort {
  getSession(): ReadonlyReadingSessionView | null;
  clearQueue(): void;
  evictCard(id: string, autoRefresh: boolean): void;
  dropIfOrphan(): void;
  stop(): boolean;
  start(folderId: string | null, cardIds?: readonly string[]): StudySnapshot;
  refresh(): StudySnapshot | null;
  refreshIfActive(id: string): StudySnapshot | null;
  focus(id: string): StudySnapshot;
  snapshot(): StudySnapshot;
  buryActive(input: ReviewSubmission): { change: BuryChange; study: StudySnapshot };
  pauseActive(input: ReviewSubmission): {
    change: { id: string; before: Schedule; after: Schedule; eventId?: string } | null;
    study: StudySnapshot;
  };
  undoPause(change: { id: string; before: Schedule; after: Schedule; eventId?: string } | null): StudySnapshot | null;
  undoBury(change: BuryChange): StudySnapshot | null;
  submitAction(input: {
    sessionId: string;
    token: string;
    revision: number;
    action?: 'read' | 'later' | 'soon' | 'dismiss';
    position?: number;
  }): StudySnapshot;
  unqueue(id: string, sessionId?: string): StudySnapshot;
  applyUndo: ReadingSessionMachine['applyUndo'];
}

export interface CoordinatorEnv {
  store: StudyStore;
  pool: DeckSchedulerPool;
  cacheHub: StudyCacheHub;
  lifecycle: StudyLifecycle;
  review: ReviewSessionMachine;
  reading: ReadingMachinePort;
  now: () => number;
}

export class StudyCoordinator {
  currentMode: StudyMode = 'cards';

  constructor(private readonly env: CoordinatorEnv) {}

  clearQueues(): void {
    this.env.review.clearQueue();
    this.env.reading.clearQueue();
  }

  selectedMachine(mode?: StudyMode) {
    const [a, b] =
      mode === 'cards'
        ? [this.env.review, null]
        : mode === 'reading'
          ? [this.env.reading, null]
          : this.currentMode === 'cards'
            ? [this.env.review, this.env.reading]
            : [this.env.reading, this.env.review];
    return a.getSession() ? a : b?.getSession() ? b : null;
  }

  activeMachine(mode?: StudyMode) {
    const machine = this.selectedMachine(mode);
    if (!machine) throw Error(t('当前没有进入复习。'));
    return machine;
  }

  focus(id: string, mode?: StudyMode): StudySnapshot {
    const machine = this.activeMachine(mode);
    // 树和浏览窗口可能仍持有旧选中项。不得让过期的聚焦请求将留存卡重新放回会话。
    if (hasHoldTag(this.env.store.repository, id)) {
      machine.evictCard(id, true);
      return machine.snapshot();
    }
    return machine.focus(id);
  }

  machineById(id: string, required = false) {
    const m =
      this.env.review.getSession()?.id === id
        ? this.env.review
        : this.env.reading.getSession()?.id === id
          ? this.env.reading
          : null;
    if (required && !m) throw Error(t('复习会话已改变。'));
    return m;
  }

  activeRef = () => {
    const s = this.activeMachine().getSession()!;
    return { mode: s.mode, folderId: s.folderId };
  };

  afterSettings = (rescheduleTarget: string | null | boolean) => {
    this.env.cacheHub.invalidate();
    this.clearQueues();
    if (typeof rescheduleTarget === 'string') this.env.lifecycle.rescheduleCards(rescheduleTarget);
    else if (rescheduleTarget) this.env.lifecycle.rescheduleCards(null);
  };

  hierarchyChanged() {
    this.env.cacheHub.invalidate();
    return this.env.pool.reloadHierarchy(() => {
      this.afterSettings(false);
      this.env.review.dropIfOrphan();
      this.env.reading.dropIfOrphan();
      if (!this.selectedMachine(this.currentMode)) {
        this.currentMode = this.env.review.getSession() ? 'cards' : 'reading';
      }
    });
  }

  setHold(id: string, hold: boolean, undoGroup?: string) {
    const group = randomUUID();
    this.env.store.repository.transaction(() => {
      const undo = undoGroup ? holdUndoEvents(this.env.store.repository, [id], undoGroup, hold) : null;
      this.env.lifecycle.setHold(id, hold, group, undo?.get(id));
    });
    this.clearQueues();
    if (hold) {
      for (const m of [this.env.review, this.env.reading]) {
        m.evictCard(id, true);
      }
    }
    this.env.cacheHub.invalidate();
    return group;
  }

  setHoldBatch(ids: string[], hold: boolean, undoGroup?: string, check?: (committing?: boolean) => void) {
    const group = randomUUID();
    const uniqueIds = [...new Set(ids)];
    if (!uniqueIds.length) return;
    this.env.store.repository.transaction(() => {
      check?.();
      const { cardIds, holdIds } = this.env.store.repository.directory.listActiveCardHoldState(uniqueIds);
      const kind = assertHoldBatchAllowed(cardIds, holdIds, hold ? 'hold' : 'unhold');
      if (cardIds.length !== uniqueIds.length || (hold ? kind !== 'normal' : !holdIds.size))
        throw Error(t('卡片状态已变化，请重新确认。'));
      const targets = kind === 'mixed' ? cardIds.filter(id => holdIds.has(id)) : uniqueIds;
      const undo = undoGroup ? holdUndoEvents(this.env.store.repository, targets, undoGroup, hold) : null;
      for (const id of targets) {
        check?.();
        this.env.lifecycle.setHold(id, hold, group, undo?.get(id), targets.length);
      }
      check?.(true);
    });
    this.clearQueues();
    if (hold) {
      for (const id of uniqueIds) {
        for (const m of [this.env.review, this.env.reading]) {
          m.evictCard(id, true);
        }
      }
    }
    this.env.cacheHub.invalidate();
    return group;
  }

  bury(id: string, mode?: StudyMode): BuryChange {
    const change = this.env.lifecycle.buryCard(id);
    if (!mode) this.clearQueues();
    for (const m of [this.env.review, this.env.reading]) {
      m.evictCard(id, !mode);
    }
    this.env.cacheHub.invalidate();
    return change;
  }

  undoPause(
    change: { id: string; before: Schedule; after: Schedule; eventId?: string } | null,
    sessionId?: string,
  ): StudySnapshot | null {
    const m = sessionId ? this.machineById(sessionId) : this.selectedMachine();
    if (m) return m.undoPause(change);
    if (change) {
      this.env.store.undoPauseSchedule(this.env.now, change);
      this.env.cacheHub.invalidate();
    }
    return null;
  }

  undoBury(change: BuryChange, sessionId: string): StudySnapshot | null {
    const m = this.machineById(sessionId);
    if (m) return m.undoBury(change);
    this.env.store.undoBurySchedule(this.env.now, change, t('卡片的排程已变化，无法撤销。'));
    this.env.cacheHub.invalidate();
    return null;
  }

  setCardTag(id: string, tag: string, on: boolean): void {
    if (tag.trim() === 'later') {
      const db = this.env.store.repository;
      db.transaction(() => {
        const before = readSchedule(db, id);
        if (!before) throw Error(t('卡片不存在。'));
        setNodeTagFlag(db, id, 'later', on);
        recordTagChange(db, id, this.env.now(), before, readSchedule(db, id)!);
      });
      this.env.cacheHub.invalidate();
      return;
    }
    runSetCardTag(
      this.env.store.repository,
      {
        setHold: (c, f) => this.setHold(c, f),
        bury: c => {
          this.bury(c);
        },
        unbury: c => {
          this.env.lifecycle.unburyCard(c);
        },
        invalidate: () => this.env.cacheHub.invalidate(),
      },
      id,
      tag,
      on,
    );
  }

  nodeState(id: string) {
    return buildNodeState(
      this.env.store.repository,
      this.env.now(),
      cid => pushPriority({ repository: this.env.store.repository, settings: this.env.pool.getSettings() }, cid),
      id,
    );
  }

  start(folderId?: string | null, mode?: 'mixed' | 'reading' | 'cards', cardIds?: readonly string[]): StudySnapshot {
    if (mode && !['mixed', 'reading', 'cards'].includes(mode)) throw Error(t('复习模式无效。'));
    const activeMode: StudyMode = mode === 'reading' ? 'reading' : 'cards';
    if (activeMode === 'reading' && cardIds?.length) {
      this.currentMode = 'reading';
      return this.env.reading.start(null, cardIds);
    }
    if (folderId && isReviewDeckId(folderId)) return this.startDeck(folderId, activeMode);
    this.currentMode = activeMode;
    return activeMode === 'reading' ? this.env.reading.start(null) : this.env.review.startAll();
  }

  startDeck(folderId: string, mode: StudyMode = 'cards'): StudySnapshot {
    if (
      typeof folderId !== 'string' ||
      !this.env.pool.getProfiles().folders.has(folderId) ||
      (mode === 'reading' && isReviewDeckId(folderId))
    ) {
      throw Error(t('牌组不存在。'));
    }
    this.currentMode = mode;
    return mode === 'reading' ? this.env.reading.start(folderId) : this.env.review.startDeck(folderId);
  }

  startFiltered(filter: FilteredClozeFilter = {}): StudySnapshot {
    this.currentMode = 'cards';
    return this.env.review.startFiltered(filter);
  }

  invalidateReviewQueue(): void {
    this.env.cacheHub.invalidate();
    this.env.review.clearQueue();
  }

  undo(requestedId?: string, sessionId?: string): StudySnapshot | null {
    const selected = sessionId ? this.machineById(sessionId, true)! : (this.selectedMachine() ?? undefined);
    return dispatchStudyUndo(
      this.env.store.repository,
      this.env.now,
      this.env.review,
      this.env.reading,
      selected,
      requestedId,
      sessionId,
    );
  }

  againDependents(input: ReviewSubmission) {
    if (this.env.reading.getSession()?.id === input.sessionId) throw Error(t('请在检测卡复习中操作。'));
    return this.env.review.againDependents(input);
  }

  grade(
    input: ReviewSubmission & {
      rating?: 1 | 2 | 3 | 4;
      action?: 'read' | 'later' | 'soon' | 'dismiss';
      position?: number;
      againChildren?: import('../core/model').AgainChildSelection[];
    },
  ): StudySnapshot {
    return this.machineById(input.sessionId, true) === this.env.review
      ? this.env.review.grade(input)
      : this.env.reading.submitAction(input);
  }

  unqueue(id: string, sessionId?: string): StudySnapshot {
    if (!this.env.reading.getSession()) throw Error(t('当前没有进入复习。'));
    if (hasHoldTag(this.env.store.repository, id)) throw Error(t('处于留存判断的卡片不提供此操作。'));
    return this.env.reading.unqueue(id, sessionId);
  }
}

function computeLearnAheadMs(settings: StudySettings): number {
  const minutes = Number(settings.learnAheadMinutes ?? 20);
  return Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0;
}

export function createStudySubsystems(repository: Repository, settings: StudySettings, now: () => number) {
  const store = new StudyStore(repository);
  const pool = new DeckSchedulerPool(repository, settings, now);
  bindClearReplayPool(repository, pool);
  const cacheHub = new StudyCacheHub<ReturnType<typeof computeReviewDeckCounts>>(repository, store, pool, now);
  const lifecycle = new StudyLifecycle({ store, pool, cacheHub, now });
  const analytics = new StudyAnalytics({
    store,
    pool,
    cacheHub,
    lifecycle,
    now,
    learnAheadMs: () => computeLearnAheadMs(pool.getSettings()),
  });
  const env = { store, pool, cacheHub, lifecycle, analytics, now };
  const reviewSession = new ReviewSessionMachine(env);
  const readingSession = new ReadingSessionMachine({
    settings: () => pool.getSettings(),
    now,
    folders: {
      has: folderId => pool.getProfiles().folders.has(folderId),
      title: folderId => pool.getProfiles().folders.get(folderId)?.title ?? t('牌组'),
      inSubtree: (nodeFolderId, sessionFolderId) => {
        const folders = pool.getProfiles().folders;
        for (let id = nodeFolderId; id; id = folders.get(id)?.parentId ?? null) {
          if (id === sessionFolderId) return folders.has(id);
        }
        return false;
      },
    },
    store: {
      repository: store.repository,
      isReviewCardEnabled: id => store.isReviewCardEnabled(id),
      isNodePushReady: id => store.isNodePushReady(id),
      isReadingDismissed: id => store.isReadingDismissed(id),
      getRawReadingStateRow: id => store.getRawReadingStateRow(id) as ReadingRow | undefined,
      getReviewDeckId: id => store.getReviewDeckId(id),
      nextReadingDueAt: folderId => store.nextReadingDueAt(folderId),
      updateReadingPosition: (id, position) => store.updateReadingPosition(id, position),
      updateNodePriority: (id, priority) => store.updateNodePriority(id, priority),
      applyLaterRule: (id, at) => applyLaterRule(repository, pool.getSettings(), id, at),
      withOperationSnapshot: (id, before) => store.withOperationSnapshot(id, before),
      insertStudyOperation: input => store.insertStudyOperation(input),
      appendReadingOp: eventId => appendSyncOp(store.repository, 'reading', eventId),
      recordPriorityHistory: (id, at, eventId, undo) => recordPriorityHistory(store.repository, id, at, eventId, undo),
      readSchedule: id => readSchedule(store.repository, id),
      recordTagChange: (id, at, before, after) => recordTagChange(store.repository, id, at, before, after),
      undoPauseSchedule: change => store.undoPauseSchedule(now, change),
      undoBurySchedule: (change, message) => store.undoBurySchedule(now, change, message),
    },
    queue: {
      candidates: (folderId, deferred, probeOtherThan) =>
        analytics.readingCandidates(folderId, deferred, probeOtherThan),
      sessionCounts: folderId => analytics.readingSessionCounts(folderId),
      hasReadingQuota: (session, folderId, dueAt) =>
        analytics.hasQuotaFor({ mode: 'reading', folderId: session.folderId }, folderId, 1, dueAt, 0),
      shouldCleanupBuried: (at, dayStartHour) => cacheHub.counts.shouldCleanupBuried(at, dayStartHour),
      invalidate: () => cacheHub.invalidate(),
      beginReadingMutation: () => (inStudyTransaction(store.repository) ? null : loadBalanceStamp(store.repository)),
      finishReadingMutation: ({ preStamp, now: at, dayStart, folderId, before, after }) => {
        if (!preStamp || inStudyTransaction(store.repository)) return false;
        const folders = pool.getProfiles().folders;
        const folderChain: string[] = [];
        const seen = new Set<string>();
        for (let id = folderId; id && !seen.has(id); id = folders.get(id)?.parentId ?? null) {
          seen.add(id);
          folderChain.push(id);
        }
        const applied = cacheHub.counts.applyReadingDelta({
          preStamp,
          postStamp: loadBalanceStamp(store.repository),
          now: at,
          dayStart,
          folderChain,
          folderId,
          before,
          after,
        });
        if (applied) cacheHub.invalidateCounts(false, { stats: true });
        return applied;
      },
      subscribeInvalidation: listener =>
        cacheHub.bus.subscribe(['queue', 'dependencies', 'hierarchy', 'settings'], listener),
    },
    lifecycle: {
      register: id => lifecycle.register(id),
      buryCard: id => lifecycle.buryCard(id),
      setEnabled: (id, on, mode) => lifecycle.setEnabled(id, on, mode),
      restoreEnabledBatch: (changes, undo) => lifecycle.restoreEnabledBatch(changes, undo),
      cleanupExpiredBuriedTags: at => lifecycle.cleanupExpiredBuriedTags(at),
    },
  });
  const coord = new StudyCoordinator({ ...env, review: reviewSession, reading: readingSession });
  return { store, pool, cacheHub, lifecycle, analytics, reviewSession, readingSession, coord };
}
