/** 双区会话路由与跨模式生命周期协调器。 */
import { t } from '../core/i18n';
import { isReviewDeckId, type StudySnapshot } from '../core/model';
import type { StudySettings } from '../core/settings';
import type { Repository } from '../data/database';
import { pushPriority } from '../reading/push';
import { ReadingSessionMachine } from '../reading/session';
import type { Schedule } from '../sync/op-reducers';
import { computeReviewDeckCounts, StudyAnalytics } from './analytics';
import { StudyCacheHub } from './cache-bus';
import { DeckSchedulerPool } from './deck-scheduler';
import { type BuryChange, StudyLifecycle } from './lifecycle';
import { StudyStore } from './store';
import { buildNodeState, ReviewSessionMachine, type ReviewSubmission, runSetCardTag } from './review-session';

export type StudyMode = 'cards' | 'reading';

export interface ReadingMachinePort {
  getSession(): {
    id: string;
    mode: 'reading';
    folderId: string | null;
    queue: string[];
    current: string | null;
    history: string[];
  } | null;
  clearQueue(): void;
  dropIfOrphan(): void;
  stop(): boolean;
  start(folderId: string | null): StudySnapshot;
  refresh(): StudySnapshot | null;
  refreshIfActive(id: string): StudySnapshot | null;
  focus(id: string): StudySnapshot;
  snapshot(): StudySnapshot;
  buryActive(input: ReviewSubmission): { change: BuryChange; study: StudySnapshot };
  pauseActive(input: ReviewSubmission): {
    change: { id: string; before: Schedule; after: Schedule } | null;
    study: StudySnapshot;
  };
  undoPause(change: { id: string; before: Schedule; after: Schedule } | null): StudySnapshot | null;
  undoBury(change: BuryChange): StudySnapshot | null;
  submitAction(input: {
    sessionId: string;
    token: string;
    revision: number;
    action?: 'read' | 'later' | 'soon' | 'dismiss';
    position?: number;
  }): StudySnapshot;
  unqueue(id: string): StudySnapshot;
  applyUndo(eventId: string, nodeId: string, eventSessionId: string, restore: () => void): StudySnapshot | null;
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

  bury(id: string, mode?: StudyMode): BuryChange {
    const change = this.env.lifecycle.buryCard(id);
    if (!mode) this.clearQueues();
    for (const m of [this.env.review, this.env.reading]) {
      const s = m.getSession();
      if (!s) continue;
      s.queue = s.queue.filter(q => q !== id);
      if (s.current === id) {
        s.current = null;
        if (!mode) m.refresh();
      }
    }
    this.env.cacheHub.invalidate();
    return change;
  }

  undoPause(
    change: { id: string; before: Schedule; after: Schedule } | null,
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
    runSetCardTag(
      this.env.store.repository,
      {
        setHold: (c, f) => this.env.lifecycle.setHold(c, f),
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

  start(folderId?: string | null, mode?: StudySettings['studyMode']): StudySnapshot {
    if (mode && !['mixed', 'reading', 'cards'].includes(mode)) throw Error(t('复习模式无效。'));
    const activeMode: StudyMode = mode === 'reading' ? 'reading' : 'cards';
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

  unqueue(id: string): StudySnapshot {
    if (!this.env.reading.getSession()) throw Error(t('当前没有进入复习。'));
    return this.env.reading.unqueue(id);
  }
}

export function createStudySubsystems(repository: Repository, settings: StudySettings, now: () => number) {
  const store = new StudyStore(repository);
  const pool = new DeckSchedulerPool(repository, settings, now);
  const cacheHub = new StudyCacheHub<ReturnType<typeof computeReviewDeckCounts>>(repository, store, pool);
  let coord!: StudyCoordinator;
  const lifecycle = new StudyLifecycle({ store, pool, cacheHub, now, clearQueues: () => coord.clearQueues() });
  const analytics = new StudyAnalytics({
    store,
    pool,
    cacheHub,
    lifecycle,
    now,
    learnAheadMs: () => reviewSession.learnAheadMs(),
  });
  const env = { store, pool, cacheHub, lifecycle, analytics, now };
  const reviewSession = new ReviewSessionMachine(env);
  const readingSession = new ReadingSessionMachine(env);
  coord = new StudyCoordinator({ ...env, review: reviewSession, reading: readingSession });
  cacheHub.bus.subscribe(['dependencies', 'hierarchy', 'settings'], () => coord.clearQueues());
  return { store, pool, cacheHub, lifecycle, analytics, reviewSession, readingSession, coord };
}
