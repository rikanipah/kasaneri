/** 学习领域门面：组合存储、配置池、失效总线、生命周期、统计及双区会话子包。 */
import type { AgainChildSelection, PrerequisiteChange, StudySnapshot } from '../core/model';
import type { StudySettings } from '../core/settings';
import type { Repository } from '../data/database';
import type { ReadingSessionMachine } from '../reading/session';
import type { Schedule } from '../sync/op-reducers';
import type { computeReviewDeckCounts, StudyAnalytics } from './analytics';
import type { StudyCacheHub } from './cache-bus';
import type { DeckSchedulerPool } from './deck-scheduler';
import type { BuryChange, StudyLifecycle } from './lifecycle';
import { dispatchStudyUndo, type ReviewSessionMachine } from './review-session';
import { createStudySubsystems, type StudyCoordinator } from './wiring';
import { type FilteredClozeFilter, loadNormalizedStudySettings, seedMissingStudyCards, type StudyStore } from './store';

type Sub = { sessionId: string; token: string; revision: number };
type Mode = 'cards' | 'reading';

export class StudyService {
  private readonly store: StudyStore;
  private readonly pool: DeckSchedulerPool;
  private readonly cacheHub: StudyCacheHub<ReturnType<typeof computeReviewDeckCounts>>;
  private readonly lifecycle: StudyLifecycle;
  private readonly analytics: StudyAnalytics;
  private readonly reviewSession: ReviewSessionMachine;
  private readonly readingSession: ReadingSessionMachine;
  private readonly coord: StudyCoordinator;

  get scheduling() {
    return this.pool.loadBalancer;
  }
  get sessions() {
    return { cards: this.reviewSession.getSession(), reading: this.readingSession.getSession() };
  }

  private constructor(
    readonly repository: Repository,
    settings: StudySettings,
    private now: () => number,
  ) {
    const sub = createStudySubsystems(repository, settings, () => this.now());
    this.store = sub.store;
    this.pool = sub.pool;
    this.cacheHub = sub.cacheHub;
    this.lifecycle = sub.lifecycle;
    this.analytics = sub.analytics;
    this.reviewSession = sub.reviewSession;
    this.readingSession = sub.readingSession;
    this.coord = sub.coord;
  }

  static async create(repository: Repository, now: () => number = Date.now): Promise<StudyService> {
    const service = new StudyService(repository, loadNormalizedStudySettings(repository), now);
    await service.hierarchyChanged();
    seedMissingStudyCards(repository, id => service.register(id));
    return service;
  }

  config = () => this.pool.config();
  hierarchyChanged = () => this.coord.hierarchyChanged();
  deckConfig = (folderId: string) => this.pool.deckConfig(folderId);
  saveDeckConfig = (input: { folderId: string; overrides: unknown }) =>
    this.pool.saveDeckConfig(input, id => this.coord.afterSettings(id));
  saveConfig = (input: { settings: unknown; shortcuts: unknown }) =>
    this.pool.saveConfig(input, all => this.coord.afterSettings(all));
  applySyncedSettings = <T>(apply: () => T, changed: (r: T) => boolean) =>
    this.pool.applySyncedSettings(apply, changed, all => this.coord.afterSettings(all));
  reloadSettings = () => this.pool.reloadSettings(all => this.coord.afterSettings(all));
  invalidate = (dependencies = true) => this.cacheHub.invalidate(dependencies);
  invalidateReviewQueue = () => {
    this.invalidate();
    this.reviewSession.clearQueue();
  };
  prerequisites = (id: string) => this.cacheHub.prerequisites(id);
  setPrerequisite = (input: PrerequisiteChange) => this.cacheHub.setPrerequisite(input);
  register = (id: string, reviewDeckId?: string) => this.lifecycle.register(id, reviewDeckId);
  rescheduleCards = (folderId: string | null) => this.lifecycle.rescheduleCards(folderId);
  setPriority = (id: string, p: number | null, reading?: Sub & { position: number }) =>
    this.readingSession.setPriority(id, p, reading);
  setEnabled = (id: string, enabled: boolean, mode: 'preserve' | 'new' = 'preserve') =>
    this.lifecycle.setEnabled(id, enabled, mode);
  setEnabledBatch = (ids: string[], enabled: boolean) =>
    this.repository.transaction(() => ids.flatMap(id => this.setEnabled(id, enabled) ?? []));
  restoreEnabledBatch = (changes: { id: string; before: Schedule; after: Schedule }[], preserveBurial = false) =>
    this.lifecycle.restoreEnabledBatch(changes, preserveBurial);
  enrollReading = (input: Sub & { id: string; memoryMode: 'preserve' | 'new'; useDefaultDeck?: true }) =>
    this.readingSession.enrollToReview(input);
  undoReadingEnrollment = (
    c: Parameters<StudyService['restoreEnabledBatch']>[0][number],
    sid?: string,
    prev?: string,
  ) => this.readingSession.undoEnrollment(c, sid, prev);
  setHold = (id: string, hold: boolean) => this.lifecycle.setHold(id, hold);
  setPushEnabled = (id: string, enabled: boolean) => this.lifecycle.setPushEnabled(id, enabled);
  changeKind = (id: string, kind: 'topic' | 'material' | 'cloze') => this.lifecycle.changeKind(id, kind);
  resetMemory = (id: string) => this.lifecycle.resetMemory(id);
  clearMemoryHistory = (id: string) => this.lifecycle.clearMemoryHistory(id);
  unbury = (id: string) => this.lifecycle.unburyCard(id);
  bury = (id: string, mode?: Mode) => this.coord.bury(id, mode);
  buryActive = (input: Sub) => this.coord.machineById(input.sessionId, true)!.buryActive(input);
  pauseActive = (input: Sub) => this.coord.machineById(input.sessionId, true)!.pauseActive(input);
  undoPause = (change: { id: string; before: Schedule; after: Schedule } | null, sid?: string) =>
    this.coord.undoPause(change, sid);
  undoBury = (change: BuryChange, sid: string) => this.coord.undoBury(change, sid);
  setCardTag = (id: string, tag: string, on: boolean) => this.coord.setCardTag(id, tag, on);
  nodeState = (id: string) => this.coord.nodeState(id);
  leechLapses = (id: string) => this.store.countActiveLapses(id);
  counts = () => this.analytics.counts();
  folderCounts = () => this.analytics.folderCounts(this.coord.activeRef);
  reviewDeckCounts = () => this.analytics.reviewDeckCounts(this.coord.activeRef);
  start = (folderId?: string | null, mode?: StudySettings['studyMode']) => this.coord.start(folderId, mode);
  startDeck = (folderId: string, mode: Mode = 'cards') => this.coord.startDeck(folderId, mode);
  startFiltered = (filter: FilteredClozeFilter = {}) => {
    this.coord.currentMode = 'cards';
    return this.reviewSession.startFiltered(filter);
  };
  stop = (mode?: Mode) => this.coord.selectedMachine(mode)?.stop() ?? true;
  refreshIfActive = (sessionId: string) => this.coord.machineById(sessionId)?.refreshIfActive(sessionId) ?? null;
  refresh = (mode?: Mode) => this.coord.selectedMachine(mode)?.refresh() ?? null;
  focus = (id: string, mode?: Mode) => this.coord.activeMachine(mode).focus(id);
  snapshot = (mode?: Mode) => this.coord.activeMachine(mode).snapshot();
  setReadingPosition = (id: string, pos: number) => this.store.updateReadingPosition(id, pos);
  cardInfo = (input: { id: string; offset?: number; horizon?: number }) => this.analytics.cardInfo(input);
  statistics = (input: Parameters<StudyAnalytics['statistics']>[0] = {}) => this.analytics.statistics(input);
  readingStatistics = (input: Parameters<StudyAnalytics['readingStatistics']>[1] = {}) =>
    this.analytics.readingStatistics(this.coord.activeRef, input);
  simulateWorkload = (folderId: string | null) => this.analytics.simulateWorkload(folderId);
  againDependents = (input: Sub) => this.coord.againDependents(input);
  recordForgotten = (id: string) => this.reviewSession.recordForgotten(id);
  grade = (
    input: Sub & {
      rating?: 1 | 2 | 3 | 4;
      action?: 'read' | 'later' | 'soon' | 'dismiss';
      position?: number;
      againChildren?: AgainChildSelection[];
    },
  ) => this.coord.grade(input);
  unqueue = (id: string) => this.coord.unqueue(id);
  undo(): StudySnapshot;
  undo(eventId: string | undefined, sessionId?: string): StudySnapshot | null;
  undo(requestedId?: string, sessionId?: string): StudySnapshot | null {
    const selected = sessionId ? this.coord.machineById(sessionId, true)! : (this.coord.selectedMachine() ?? undefined);
    return dispatchStudyUndo(
      this.repository,
      this.now,
      this.reviewSession,
      this.readingSession,
      selected,
      requestedId,
      sessionId,
    );
  }
}
