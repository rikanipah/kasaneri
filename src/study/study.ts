/** 学习领域门面：组合存储、配置池、失效总线、生命周期、统计及双区会话子包。 */
import type {
  KindChangeUndoSnapshot,
  PrerequisiteChange,
  PriorityEvent,
  Repository,
  StudySnapshot,
} from '../core/model';
import type { StudySettings } from '../core/settings';
import type { ReadingSessionMachine } from '../reading/session';
import type { StudyAnalytics } from './analytics';
import type { DeckSchedulerPool } from './deck-scheduler';
import { type BatchCommit, type BuryChange, recordExcerpt, undoExcerpt } from './lifecycle';
import { type FilteredClozeFilter, loadNormalizedStudySettings, seedMissingStudyCards } from './store';
import { createStudySubsystems, type StudyCoordinator } from './wiring';

type Sub = { sessionId: string; token: string; revision: number };
type Mode = 'cards' | 'reading';

export class StudyService {
  private readonly sub: ReturnType<typeof createStudySubsystems>;
  private get pool() {
    return this.sub.pool;
  }
  get scheduling() {
    return this.pool.loadBalancer;
  }
  get sessions() {
    return { cards: this.sub.reviewSession.getSession(), reading: this.sub.readingSession.getSession() };
  }

  private constructor(
    readonly repository: Repository,
    settings: StudySettings,
    private now: () => number,
  ) {
    this.sub = createStudySubsystems(repository, settings, () => this.now());
  }

  static async create(repository: Repository, now: () => number = Date.now): Promise<StudyService> {
    const service = new StudyService(repository, loadNormalizedStudySettings(repository), now);
    await service.hierarchyChanged();
    seedMissingStudyCards(repository, id => service.register(id));
    return service;
  }

  config = () => this.pool.config();
  hierarchyChanged = () => this.sub.coord.hierarchyChanged();
  deckConfig = (folderId: string) => this.pool.deckConfig(folderId);
  previewConfig = (input: { settings: unknown; shortcuts: unknown }) =>
    this.pool.previewUpdate({ ...input, scope: 'global' }, (...a) => this.sub.lifecycle.planReschedule(...a));
  previewDeckConfig = (input: { folderId: string; overrides: unknown }) =>
    this.pool.previewUpdate({ ...input, scope: 'deck' }, (...a) => this.sub.lifecycle.planReschedule(...a));
  confirmConfig = (token: string) =>
    this.pool.confirmUpdate(token, 'global', () => this.sub.coord.afterSettings(false));
  confirmDeckConfig = (token: string) =>
    this.pool.confirmUpdate(token, 'deck', () => this.sub.coord.afterSettings(false));
  planBatch = (items: Parameters<DeckSchedulerPool['planBatch']>[0]) =>
    this.pool.planBatch(items, (...a) => this.sub.lifecycle.planReschedule(...a));
  commitBatchGroup = (...args: BatchCommit) =>
    this.sub.lifecycle.commitBatchGroup(() => this.sub.coord.afterSettings(false), ...args);
  saveOptimization = (
    id: string | null,
    weights: number[],
    verify: () => void,
    checkpoint: Parameters<DeckSchedulerPool['saveOptimization']>[3],
  ) => this.pool.saveOptimization(id, weights, verify, checkpoint, () => this.sub.coord.afterSettings(false));
  cancelConfigPreview = (token: string) => this.pool.cancelPreview(token);
  saveDeckConfig = (input: { folderId: string; overrides: unknown }, requirePreview = false) =>
    this.pool.saveDeckConfig(input, id => this.sub.coord.afterSettings(id), requirePreview);
  saveConfig = (input: { settings: unknown; shortcuts: unknown }, requirePreview = false) =>
    this.pool.saveConfig(input, all => this.sub.coord.afterSettings(all), requirePreview);
  applySyncedSettings = <T>(apply: () => T, changed: (r: T) => boolean) =>
    this.pool.applySyncedSettings(apply, changed, all => this.sub.coord.afterSettings(all));
  reloadSettings = (reschedule = true) =>
    this.pool.reloadSettings(all => this.sub.coord.afterSettings(reschedule && all));
  invalidate = (dependencies = true) => this.sub.cacheHub.invalidate(dependencies);
  invalidateReviewQueue = () => this.sub.coord.invalidateReviewQueue();
  prerequisites = (id: string) => this.sub.cacheHub.prerequisites(id);
  setPrerequisite = (input: PrerequisiteChange) => this.sub.cacheHub.setPrerequisite(input);
  register = (id: string, reviewDeckId?: string) => this.sub.lifecycle.register(id, reviewDeckId);
  rescheduleCards = (folderId: string | null) => this.sub.lifecycle.rescheduleCards(folderId);
  setPriority = (id: string, p: number | null, reading?: Sub & { position: number }, priorityEvent?: PriorityEvent) =>
    this.sub.readingSession.setPriority(id, p, reading, priorityEvent);
  setEnabled = (id: string, enabled: boolean, mode: 'preserve' | 'new' = 'preserve') =>
    this.sub.lifecycle.setEnabled(id, enabled, mode);
  previewEnrollment = (ids: string[]) => this.sub.lifecycle.previewEnrollment(ids);
  setEnabledBatch = (
    ids: string[],
    enabled: boolean,
    decisions?: Record<string, 'preserve' | 'new'>,
    check?: (committing?: boolean) => void,
  ) => this.sub.lifecycle.setEnabledBatch(ids, enabled, decisions, check);
  restoreEnabledBatch = (changes: BuryChange[], preserveBurial = false) =>
    this.sub.lifecycle.restoreEnabledBatch(changes, preserveBurial);
  enrollReading = (input: Sub & { id: string; memoryMode: 'preserve' | 'new'; useDefaultDeck?: true }) =>
    this.sub.readingSession.enrollToReview(input);
  undoReadingEnrollment = (...args: Parameters<ReadingSessionMachine['undoEnrollment']>) =>
    this.sub.readingSession.undoEnrollment(...args);
  setHold = (id: string, hold: boolean, group?: string) => this.sub.coord.setHold(id, hold, group);
  setHoldBatch = (ids: string[], hold: boolean, group?: string, check?: (committing?: boolean) => void) =>
    this.sub.coord.setHoldBatch(ids, hold, group, check);
  setTodoBuried = (id: string, on: boolean, event?: string) => this.sub.lifecycle.setTodoBuried(id, on, event);
  setPushEnabled = (id: string, enabled: boolean) => this.sub.lifecycle.setPushEnabled(id, enabled);
  changeKind = (id: string, kind: 'topic' | 'material' | 'cloze') => this.sub.lifecycle.changeKind(id, kind);
  undoChangeKind = (undo: KindChangeUndoSnapshot) => this.sub.lifecycle.undoChangeKind(undo);
  changeKindBatch = (ids: string[], kind: 'topic' | 'material' | 'cloze') =>
    this.sub.lifecycle.changeKindBatch(ids, kind);
  resetMemory = (id: string) => this.sub.lifecycle.resetMemory(id);
  resetTodo = (id: string) => this.sub.lifecycle.resetTodo(id);
  resetTodoBatch = (ids: string[], check?: (committing?: boolean) => void) =>
    this.sub.lifecycle.resetTodoBatch(ids, check);
  clearMemoryHistory = (id: string) => this.sub.lifecycle.clearMemoryHistory(id);
  unbury = (id: string) => this.sub.lifecycle.unburyCard(id);
  bury = (id: string, mode?: Mode) => this.sub.coord.bury(id, mode);
  buryActive = (input: Sub) => this.sub.coord.machineById(input.sessionId, true)!.buryActive(input);
  pauseActive = (input: Sub) => this.sub.coord.machineById(input.sessionId, true)!.pauseActive(input);
  undoPause = (change: BuryChange | null, sid?: string) => this.sub.coord.undoPause(change, sid);
  undoBury = (change: BuryChange, sid: string) => this.sub.coord.undoBury(change, sid);
  setCardTag = (id: string, tag: string, on: boolean) => this.sub.coord.setCardTag(id, tag, on);
  nodeState = (id: string) => this.sub.coord.nodeState(id);
  leechLapses = (id: string) => this.sub.store.countActiveLapses(id);
  counts = () => this.sub.analytics.counts();
  folderCountSummary = (readingFolderId: string | null) =>
    this.sub.analytics.folderCountSummary(this.sub.coord.activeRef, readingFolderId);
  folderCounts = () => this.folderCountSummary(null).folders;
  reviewDeckCounts = () => this.sub.analytics.reviewDeckCounts(this.sub.coord.activeRef);
  start = (folderId?: string | null, mode?: 'mixed' | 'reading' | 'cards', cardIds?: readonly string[]) =>
    this.sub.coord.start(folderId, mode, cardIds);
  startDeck = (folderId: string, mode: Mode = 'cards') => this.sub.coord.startDeck(folderId, mode);
  startFiltered = (filter?: FilteredClozeFilter) => this.sub.coord.startFiltered(filter);
  stop = (mode?: Mode) => this.sub.coord.selectedMachine(mode)?.stop() ?? true;
  refreshIfActive = (sessionId: string) => this.sub.coord.machineById(sessionId)?.refreshIfActive(sessionId) ?? null;
  refresh = (mode?: Mode) => this.sub.coord.selectedMachine(mode)?.refresh() ?? null;
  focus = (id: string, mode?: Mode) => this.sub.coord.focus(id, mode);
  snapshot = (mode?: Mode) => this.sub.coord.activeMachine(mode).snapshot();
  setReadingPosition = (id: string, pos: number) => this.sub.store.updateReadingPosition(id, pos);
  verifyReading = (id: string, c: Pick<Sub, 'sessionId' | 'token'>) => this.sub.readingSession.verifyActiveCard(id, c);
  recordDirectExcerpt = (s: string, c: string) =>
    recordExcerpt(this.repository, this.config().settings, s, c, this.now());
  undoDirectExcerpt = (childId: string) => undoExcerpt(this.repository, childId, this.now());
  cardInfo = (input: Parameters<StudyAnalytics['cardInfo']>[0]) => this.sub.analytics.cardInfo(input);
  statistics = (input: Parameters<StudyAnalytics['statistics']>[0] = {}) => this.sub.analytics.statistics(input);
  readingStatistics = (input: Parameters<StudyAnalytics['readingStatistics']>[1] = {}) =>
    this.sub.analytics.readingStatistics(this.sub.coord.activeRef, input);
  simulateWorkload = (folderId: string | null) => this.sub.analytics.simulateWorkload(folderId);
  minimumRetention = (folderId: string | null = null) => this.sub.analytics.minimumRetention(folderId);
  againDependents = (input: Sub) => this.sub.coord.againDependents(input);
  recordForgotten = (id: string) => this.sub.reviewSession.recordForgotten(id);
  grade = (input: Parameters<StudyCoordinator['grade']>[0]) => this.sub.coord.grade(input);
  gradeTreeReading = (input: Parameters<ReadingSessionMachine['gradeTreeReading']>[0]) =>
    this.sub.readingSession.gradeTreeReading(input);
  unqueue = (id: string, sessionId?: string) => this.sub.coord.unqueue(id, sessionId);
  undo(): StudySnapshot;
  undo(eventId: string | undefined, sessionId?: string): StudySnapshot | null;
  undo(requestedId?: string, sessionId?: string): StudySnapshot | null {
    return this.sub.coord.undo(requestedId, sessionId);
  }
}
