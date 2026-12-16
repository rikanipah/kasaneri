/** 学习领域门面：组合存储、配置池、失效总线、生命周期、统计及双区会话子包。 */
import type { KindChangeUndoSnapshot, PrerequisiteChange, PriorityEvent, Repository, StudySnapshot } from '../core/model';
import type { StudySettings } from '../core/settings';
import type { ReadingSessionMachine } from '../reading/session';
import { recordExcerpt, undoExcerpt } from './lifecycle';
import type { computeReviewDeckCounts, StudyAnalytics } from './analytics';
import type { StudyCacheHub } from './cache-bus';
import type { DeckSchedulerPool } from './deck-scheduler';
import type { BatchCommit, BuryChange, StudyLifecycle } from './lifecycle';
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

  private constructor(readonly repository: Repository, settings: StudySettings, private now: () => number) {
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
  previewConfig = (input: { settings: unknown; shortcuts: unknown }) =>
    this.pool.previewUpdate({ ...input, scope: 'global' }, (...args) => this.lifecycle.planReschedule(...args));
  previewDeckConfig = (input: { folderId: string; overrides: unknown }) =>
    this.pool.previewUpdate({ ...input, scope: 'deck' }, (...args) => this.lifecycle.planReschedule(...args));
  confirmConfig = (token: string) => this.pool.confirmUpdate(token, 'global', () => this.coord.afterSettings(false));
  confirmDeckConfig = (token: string) => this.pool.confirmUpdate(token, 'deck', () => this.coord.afterSettings(false));
  planBatch = (items: Parameters<DeckSchedulerPool['planBatch']>[0]) =>
    this.pool.planBatch(items, (...args) => this.lifecycle.planReschedule(...args));
  commitBatchGroup = (...args: BatchCommit) =>
    this.lifecycle.commitBatchGroup(() => this.coord.afterSettings(false), ...args);
  saveOptimization = (
    id: string | null,
    weights: number[],
    verify: () => void,
    checkpoint: Parameters<DeckSchedulerPool['saveOptimization']>[3],
  ) => this.pool.saveOptimization(id, weights, verify, checkpoint, () => this.coord.afterSettings(false));
  cancelConfigPreview = (token: string) => this.pool.cancelPreview(token);
  saveDeckConfig = (input: { folderId: string; overrides: unknown }, requirePreview = false) =>
    this.pool.saveDeckConfig(input, id => this.coord.afterSettings(id), requirePreview);
  saveConfig = (input: { settings: unknown; shortcuts: unknown }, requirePreview = false) =>
    this.pool.saveConfig(input, all => this.coord.afterSettings(all), requirePreview);
  applySyncedSettings = <T>(apply: () => T, changed: (r: T) => boolean) =>
    this.pool.applySyncedSettings(apply, changed, all => this.coord.afterSettings(all));
  reloadSettings = (reschedule = true) => this.pool.reloadSettings(all => this.coord.afterSettings(reschedule && all));
  invalidate = (dependencies = true) => this.cacheHub.invalidate(dependencies);
  invalidateReviewQueue = () => {
    this.invalidate();
    this.reviewSession.clearQueue();
  };
  prerequisites = (id: string) => this.cacheHub.prerequisites(id);
  setPrerequisite = (input: PrerequisiteChange) => this.cacheHub.setPrerequisite(input);
  register = (id: string, reviewDeckId?: string) => this.lifecycle.register(id, reviewDeckId);
  rescheduleCards = (folderId: string | null) => this.lifecycle.rescheduleCards(folderId);
  setPriority = (id: string, p: number | null, reading?: Sub & { position: number }, priorityEvent?: PriorityEvent) =>
    this.readingSession.setPriority(id, p, reading, priorityEvent);
  setEnabled = (id: string, enabled: boolean, mode: 'preserve' | 'new' = 'preserve') =>
    this.lifecycle.setEnabled(id, enabled, mode);
  previewEnrollment = (ids: string[]) => this.lifecycle.previewEnrollment(ids);
  setEnabledBatch = (ids: string[], enabled: boolean, decisions?: Record<string, 'preserve' | 'new'>) =>
    this.lifecycle.setEnabledBatch(ids, enabled, decisions);
  restoreEnabledBatch = (changes: BuryChange[], preserveBurial = false) =>
    this.lifecycle.restoreEnabledBatch(changes, preserveBurial);
  enrollReading = (input: Sub & { id: string; memoryMode: 'preserve' | 'new'; useDefaultDeck?: true }) =>
    this.readingSession.enrollToReview(input);
  undoReadingEnrollment = (...args: Parameters<ReadingSessionMachine['undoEnrollment']>) =>
    this.readingSession.undoEnrollment(...args);
  setHold = (id: string, hold: boolean, group?: string) => this.coord.setHold(id, hold, group);
  setHoldBatch = (ids: string[], hold: boolean, group?: string) => this.coord.setHoldBatch(ids, hold, group);
  setTodoBuried = (id: string, on: boolean, event?: string) => this.lifecycle.setTodoBuried(id, on, event);
  setPushEnabled = (id: string, enabled: boolean) => this.lifecycle.setPushEnabled(id, enabled);
  changeKind = (id: string, kind: 'topic' | 'material' | 'cloze') => this.lifecycle.changeKind(id, kind);
  undoChangeKind = (undo: KindChangeUndoSnapshot) => this.lifecycle.undoChangeKind(undo);
  changeKindBatch = (ids: string[], kind: 'topic' | 'material' | 'cloze') => this.lifecycle.changeKindBatch(ids, kind);
  resetMemory = (id: string) => this.lifecycle.resetMemory(id);
  resetTodo = (id: string) => this.lifecycle.resetTodo(id);
  resetTodoBatch = (ids: string[]) => this.lifecycle.resetTodoBatch(ids);
  clearMemoryHistory = (id: string) => this.lifecycle.clearMemoryHistory(id);
  unbury = (id: string) => this.lifecycle.unburyCard(id);
  bury = (id: string, mode?: Mode) => this.coord.bury(id, mode);
  buryActive = (input: Sub) => this.coord.machineById(input.sessionId, true)!.buryActive(input);
  pauseActive = (input: Sub) => this.coord.machineById(input.sessionId, true)!.pauseActive(input);
  undoPause = (change: BuryChange | null, sid?: string) => this.coord.undoPause(change, sid);
  undoBury = (change: BuryChange, sid: string) => this.coord.undoBury(change, sid);
  setCardTag = (id: string, tag: string, on: boolean) => this.coord.setCardTag(id, tag, on);
  nodeState = (id: string) => this.coord.nodeState(id);
  leechLapses = (id: string) => this.store.countActiveLapses(id);
  counts = () => this.analytics.counts();
  folderCountSummary = (readingFolderId: string | null) =>
    this.analytics.folderCountSummary(this.coord.activeRef, readingFolderId);
  folderCounts = () => this.folderCountSummary(null).folders;
  reviewDeckCounts = () => this.analytics.reviewDeckCounts(this.coord.activeRef);
  start = (folderId?: string | null, mode?: 'mixed' | 'reading' | 'cards') => this.coord.start(folderId, mode);
  startDeck = (folderId: string, mode: Mode = 'cards') => this.coord.startDeck(folderId, mode);
  startFiltered = (filter: FilteredClozeFilter = {}) => {
    this.coord.currentMode = 'cards';
    return this.reviewSession.startFiltered(filter);
  };
  stop = (mode?: Mode) => this.coord.selectedMachine(mode)?.stop() ?? true;
  refreshIfActive = (sessionId: string) => this.coord.machineById(sessionId)?.refreshIfActive(sessionId) ?? null;
  refresh = (mode?: Mode) => this.coord.selectedMachine(mode)?.refresh() ?? null;
  focus = (id: string, mode?: Mode) => this.coord.focus(id, mode);
  snapshot = (mode?: Mode) => this.coord.activeMachine(mode).snapshot();
  setReadingPosition = (id: string, pos: number) => this.store.updateReadingPosition(id, pos);
  verifyReading = (id: string, c: Pick<Sub, 'sessionId' | 'token'>) => this.readingSession.verifyActiveCard(id, c);
  recordDirectExcerpt = (s: string, c: string) =>
    recordExcerpt(this.repository, this.config().settings, s, c, this.now());
  undoDirectExcerpt = (childId: string) => undoExcerpt(this.repository, childId, this.now());
  cardInfo = (input: Parameters<StudyAnalytics['cardInfo']>[0]) => this.analytics.cardInfo(input);
  statistics = (input: Parameters<StudyAnalytics['statistics']>[0] = {}) => this.analytics.statistics(input);
  readingStatistics = (input: Parameters<StudyAnalytics['readingStatistics']>[1] = {}) =>
    this.analytics.readingStatistics(this.coord.activeRef, input);
  simulateWorkload = (folderId: string | null) => this.analytics.simulateWorkload(folderId);
  minimumRetention = (folderId: string | null = null) => this.analytics.minimumRetention(folderId);
  againDependents = (input: Sub) => this.coord.againDependents(input);
  recordForgotten = (id: string) => this.reviewSession.recordForgotten(id);
  grade = (input: Parameters<StudyCoordinator['grade']>[0]) => this.coord.grade(input);
  gradeTreeReading = (input: Parameters<ReadingSessionMachine['gradeTreeReading']>[0]) =>
    this.readingSession.gradeTreeReading(input);
  unqueue = (id: string, sessionId?: string) => this.coord.unqueue(id, sessionId);
  undo(): StudySnapshot;
  undo(eventId: string | undefined, sessionId?: string): StudySnapshot | null;
  undo(requestedId?: string, sessionId?: string): StudySnapshot | null {
    const selected = sessionId ? this.coord.machineById(sessionId, true)! : (this.coord.selectedMachine() ?? undefined);
    return dispatchStudyUndo(this.repository, this.now, this.reviewSession, this.readingSession, selected, requestedId, sessionId);
  }
}
