/** 管理复习和待办会话，协调提交、撤销及状态更新。 */
import { t } from '../core/i18n';
import { Scheduling } from './scheduling';
import { DefaultScheduler, type DefaultSchedulerCard } from 'ts-fsrs';
import { migrateFSRS6Parameters } from 'ts-fsrs/models/fsrs-6';
import { randomUUID } from 'node:crypto';
import type { Repository } from '../data/database';
import { CardDependencies } from './card-dependencies';
import {
  DEFAULT_SETTINGS,
  normalizeSettings,
  normalizeShortcuts,
  type StudySettings,
  type ReviewSettings,
} from '../core/settings';
import { DeckProfiles, profileKey } from '../folders/decks';
import { dayStartMs } from '../core/study-day';
import { dailySlots, hasDailyQuota, type DailySlots, type QuotaContext } from './quota';
import { buildQueue, inReviewDeck, type QueueContext } from './queue';
import { applyFsrsGrade, type GradeContext } from './grade';
import {
  computeCounts,
  computeReviewDeckCounts,
  availableByFolder,
  cardInfo,
  statistics,
  readingStatistics,
  simulateWorkload,
  type StatsContext,
} from './stats';
import {
  rescheduleCards as runRescheduleCards,
  changeCardKind,
  resetCardMemory,
  clearCardMemoryHistory,
  type MutationContext,
} from './mutations';
import {
  registerStudyCard,
  setCardEnabled,
  setCardPushEnabled,
  restoreEnabledBatch as runRestoreEnabledBatch,
  setCardHold,
  buryCardRecord,
  unburyCard,
  buryRelatedCards,
  cleanupExpiredBuriedTags,
  type BuryChange,
  type EnrollmentContext,
} from './enrollment';
import { pushPriority, type PushContext } from '../reading/push';
import { setReadingPosition } from '../reading/actions';
import { type Schedule } from '../sync/study-changes';
import { DEFAULT_REVIEW_DECK_ID, isReviewDeckId } from '../core/model';
import type {
  AgainChildCandidate,
  AgainChildSelection,
  FolderCounts,
  Material,
  PrerequisiteChange,
  PrerequisiteState,
  StudySnapshot,
} from '../core/model';
import {
  advanceSessionNext,
  buildNodeState,
  buildSessionSnapshot,
  runSetCardTag,
  runUndoBury,
  runUndoPause,
  type SessionViewDeps,
} from './study-session-view';
import {
  listAgainCandidates,
  resolveCheckedAgainChildren,
  runGradeSubmission,
  runRecordForgotten,
  runReloadSettings,
  runSaveConfig,
  runSaveDeckConfig,
  runUndoSubmission,
  type ConfigSaveDeps,
} from './study-grade-undo';

type Scheduler = Awaited<ReturnType<typeof DefaultScheduler>>;
type Row = Record<string, unknown>;
type Submission = { sessionId: string; token: string; revision: number };
type SessionMode = 'cards' | 'reading';
type Session = {
  id: string;
  mode: SessionMode;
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
};

import { appendSyncOp } from '../sync/op-stream';

export class StudyService {
  private readonly sessions: Record<SessionMode, Session | null> = { cards: null, reading: null };
  private currentMode: SessionMode = 'cards';
  private statsCache: {
    at: number;
    dayStart: number;
    value: Record<string, FolderCounts>;
    total: FolderCounts;
    direct: Map<string, DailySlots>;
  } | null = null;
  private reviewCountsCache: {
    at: number;
    dayStart: number;
    value: ReturnType<typeof computeReviewDeckCounts>;
  } | null = null;
  private profiles!: DeckProfiles;
  private profileUpdates: Promise<unknown> = Promise.resolve();
  private schedulers = new Map<string, Scheduler>();
  private readonly dependencies: CardDependencies;
  private dependencyCache: { ids: Set<string>; json: string } | null = null;

  private readonly scheduling: Scheduling;
  private constructor(
    readonly repository: Repository,
    private settings: StudySettings,
    private now: () => number,
  ) {
    this.scheduling = new Scheduling(
      repository,
      () => this.settings,
      (folder: string | null) => profileKey(this.profiles.resolve(folder)),
    );
    this.dependencies = new CardDependencies(repository, (id, location) => {
      const row =
        location ??
        (repository
          .query(`SELECT n.folder_id AS folderId,r.review_deck_id AS reviewDeckId FROM nodes n
        LEFT JOIN review_cards r ON r.node_id=n.id AND n.kind='cloze' WHERE n.id=?`)
          .get(id) as { folderId?: string | null; reviewDeckId?: string | null } | undefined);
      const review = this.profiles?.resolve(row?.reviewDeckId ? String(row.reviewDeckId) : null) ?? this.settings;
      const reading = this.profiles?.resolve(row?.folderId ? String(row.folderId) : null) ?? this.settings;
      return {
        reviewDays: review.prerequisiteReviewDays,
        readingDays: reading.prerequisiteReadingDays,
        dayStartHour: this.settings.dayStartHour,
      };
    });
  }
  static async create(repository: Repository, now: () => number = Date.now): Promise<StudyService> {
    if (!repository.getSetting('dailyLimitValuesV1'))
      repository.transaction(() => {
        for (const path of ['$.newPerDay', '$.reviewPerDay']) {
          repository
            .query(
              "UPDATE settings SET value=json_set(value,?,NULL) WHERE key='studySettings' AND json_extract(value,?)=0",
            )
            .run(path, path);
          repository
            .query('UPDATE deck_settings SET overrides=json_set(overrides,?,NULL) WHERE json_extract(overrides,?)=0')
            .run(path, path);
        }
        repository.setSetting('dailyLimitValuesV1', true);
      });
    const stored = repository.getSetting('studySettings') as Record<string, unknown> | null;
    const settings = normalizeSettings({
      ...DEFAULT_SETTINGS,
      ...(stored as object),
      fontSize: repository.getSetting('fontSize') || DEFAULT_SETTINGS.fontSize,
      theme: repository.getSetting('theme') || DEFAULT_SETTINGS.theme,
    });

    if (stored && !('newPerDay' in stored) && settings.enableShortTerm === false) {
      settings.enableShortTerm = true;
      repository.setSetting('studySettings', settings);
    }
    const service = new StudyService(repository, settings, now);
    await service.hierarchyChanged();
    if (!repository.getSetting('studySeededV3')) {
      const missing = repository.db
        .prepare(`SELECT n.id FROM nodes n
        LEFT JOIN reading_state s ON s.node_id=n.id LEFT JOIN review_cards r ON r.node_id=n.id
        WHERE n.kind!='folder' AND n.deleted_at IS NULL AND((n.kind='cloze' AND r.node_id IS NULL)OR(n.kind!='cloze' AND s.node_id IS NULL))`)
        .all();
      repository.transaction(() => {
        for (const row of missing) service.register(String(row.id));
        repository.setSetting('studySeededV3', true);
      });
    }
    return service;
  }
  private static schedulerFor(settings: ReviewSettings) {
    return DefaultScheduler({
      version: settings.fsrsVersion || 'FSRS-6',
      desiredRetention: settings.desiredRetention,
      ...(settings.fsrsWeights?.length
        ? {
            weights:
              settings.fsrsVersion === 'FSRS-6' ? migrateFSRS6Parameters(settings.fsrsWeights) : settings.fsrsWeights,
          }
        : {}),
      maximumInterval: settings.maximumInterval,
      enableShortTerm: settings.enableShortTerm,
      enableFuzz: false,
      learningSteps: settings.enableShortTerm ? ((settings.learningSteps || ['1m', '10m']) as any) : [],
      relearningSteps: settings.enableShortTerm ? ((settings.relearningSteps || ['10m']) as any) : [],
      allowModelOverride: false,
    });
  }
  config() {
    return {
      settings: this.settings,
      shortcuts: normalizeShortcuts(this.repository.getSetting('shortcuts'), true),
      algorithm: 'ts-fsrs/6.0.0:' + this.settings.fsrsVersion,
    };
  }
  private async prepareProfiles(profiles: DeckProfiles) {
    for (const value of profiles.all()) {
      const key = profileKey(value);
      if (!this.schedulers.has(key)) this.schedulers.set(key, await StudyService.schedulerFor(value));
    }
  }

  private enrollmentContext(): EnrollmentContext {
    return {
      repository: this.repository,
      profiles: this.profiles,
      settings: this.settings,
      now: () => this.now(),
      reviewDeckOf: id => this.reviewDeckOf(id),
      schedulerForDeck: id => this.schedulerForDeck(id),
      clearQueues: () => this.clearQueues(),
      invalidate: () => this.invalidate(),
    };
  }
  private mutationContext(): MutationContext {
    return {
      ...this.enrollmentContext(),
      register: id => this.register(id),
      ready: (id, mode) => this.ready(id, mode),
    };
  }
  private rescheduleCards(folderId: string | null): number {
    return runRescheduleCards(this.mutationContext(), folderId);
  }
  private reviewDeckOf(id: string): string {
    return String(
      this.repository.query('SELECT review_deck_id FROM review_cards WHERE node_id=?').get(id)?.review_deck_id ??
        DEFAULT_REVIEW_DECK_ID,
    );
  }
  private schedulerForDeck(folderId: string | null) {
    return this.schedulers.get(profileKey(this.profiles.resolve(folderId)))!;
  }

  private updateProfiles<T>(update: () => Promise<T>): Promise<T> {
    const result = this.profileUpdates.then(update);
    this.profileUpdates = result.catch(() => undefined);
    return result;
  }
  hierarchyChanged() {
    this.invalidate();
    return this.updateProfiles(async () => {
      const profiles = new DeckProfiles(this.repository, this.settings);
      await this.prepareProfiles(profiles);
      this.profiles = profiles;
      this.invalidate();
      this.clearQueues();
      this.dropOrphanSessions();
    });
  }

  private dropOrphanSessions() {
    for (const mode of ['cards', 'reading'] as const) {
      const session = this.sessions[mode];
      if (!session?.folderId || this.profiles.folders.has(session.folderId)) continue;
      this.sessions[mode] = null;
    }
    if (!this.sessions[this.currentMode]) this.currentMode = this.sessions.cards ? 'cards' : 'reading';
  }
  deckConfig(folderId: string) {
    return this.profiles.configuration(folderId);
  }
  private schedulerSettingsChanged(profiles: DeckProfiles): boolean {
    return [null, ...profiles.folders.keys()].some(
      id => profileKey(this.profiles.resolve(id)) !== profileKey(profiles.resolve(id)),
    );
  }
  private configSaveDeps(): ConfigSaveDeps {
    return {
      repository: this.repository,
      now: () => this.now(),
      getSettings: () => this.settings,
      setSettings: s => {
        this.settings = s;
      },
      getProfiles: () => this.profiles,
      setProfiles: p => {
        this.profiles = p;
      },
      prepareProfiles: p => this.prepareProfiles(p),
      schedulerSettingsChanged: p => this.schedulerSettingsChanged(p),
      invalidate: () => this.invalidate(),
      clearQueues: () => this.clearQueues(),
      rescheduleCards: id => {
        this.rescheduleCards(id);
      },
    };
  }
  saveDeckConfig(input: { folderId: string; overrides: unknown }) {
    return this.updateProfiles(() => runSaveDeckConfig(this.configSaveDeps(), input));
  }
  saveConfig(input: { settings: unknown; shortcuts: unknown }) {
    return this.updateProfiles(async () => {
      await runSaveConfig(this.configSaveDeps(), input);
      return this.config();
    });
  }
  applySyncedSettings<T>(apply: () => T, changed: (result: T) => boolean): Promise<T> {
    return this.updateProfiles(async () => {
      const result = apply();
      if (changed(result)) await this.reloadSettings();
      return result;
    });
  }
  private async reloadSettings() {
    await runReloadSettings(this.configSaveDeps());
    return this.config();
  }
  invalidate(dependencies = true) {
    this.statsCache = null;
    this.reviewCountsCache = null;
    if (dependencies) this.dependencyCache = null;
    this.scheduling.invalidate();
  }
  invalidateReviewQueue() {
    this.invalidate();
    if (this.sessions.cards) this.sessions.cards.queue = [];
  }
  private clearQueues() {
    for (const session of Object.values(this.sessions)) if (session) session.queue = [];
  }

  private buriedCleanupAt = 0;
  private cleanupBuriedTags(now: number) {
    const start = dayStartMs(now, this.settings.dayStartHour);
    if (start <= this.buriedCleanupAt) return;
    this.buriedCleanupAt = start;
    cleanupExpiredBuriedTags(this.enrollmentContext(), now);
  }
  private blockedCards() {
    if (!this.dependencyCache) {
      const ids = this.dependencies.blocked();
      this.dependencyCache = { ids, json: JSON.stringify([...ids]) };
    }
    return this.dependencyCache;
  }
  prerequisites(id: string): PrerequisiteState {
    const blocked = this.blockedCards().ids;
    return {
      blocked: blocked.has(id),
      cards: this.dependencies.list(id).map(card => ({ ...card, blocked: blocked.has(card.id) })),
    };
  }
  setPrerequisite(input: PrerequisiteChange): PrerequisiteState {
    this.dependencies.setOverride(input.id, input.prerequisiteId, input.mode, input.expected);
    this.invalidate();
    this.clearQueues();
    return this.prerequisites(input.id);
  }
  register(id: string, reviewDeckId?: string) {
    registerStudyCard(this.enrollmentContext(), id, reviewDeckId);
  }
  setPriority(id: string, priority: number | null, reading?: Submission & { position: number }) {
    if (priority !== null && (!Number.isInteger(priority) || priority < 0 || priority > 9))
      throw Error(t('优先级需要 0 到 9，或选择继承。'));
    const session = reading ? this.requireSession(reading.sessionId) : this.sessions.reading;
    if (reading) {
      if (session?.mode !== 'reading' || session.current !== id) throw Error(t('复习会话已改变。'));
      const { node } = this.currentSubmission(session, reading);
      if (node.priority === priority) return this.snapshotSession(session);
    }
    this.repository.transaction(() => {
      if (
        !this.repository.query('UPDATE nodes SET priority=? WHERE id=? AND deleted_at IS NULL').run(priority, id)
          .changes
      )
        throw Error(t('项目已删除。'));
      if (reading) this.setReadingPosition(id, reading.position);
    });
    if (session?.mode !== 'reading') return;
    session.queue = reading ? this.candidates(session) : [];
    if (!reading) return;

    if (session.queue[0] === id && session.queue.length > 1)
      [session.queue[0], session.queue[1]] = [session.queue[1], session.queue[0]];
    this.next(session);
    return this.snapshotSession(session);
  }
  setEnabled(id: string, enabled: boolean, memoryMode: 'preserve' | 'new' = 'preserve') {
    return setCardEnabled(this.enrollmentContext(), id, enabled, memoryMode);
  }
  enrollReading(input: Submission & { id: string; memoryMode: 'preserve' | 'new'; useDefaultDeck?: true }) {
    const session = this.requireSession(input.sessionId);
    if (session.mode !== 'reading' || session.current !== input.id) throw Error(t('复习会话已改变。'));
    const { node } = this.currentSubmission(session, input);
    if (node.kind !== 'cloze') throw Error(t('请选择检测卡。'));
    const originalDeck = this.reviewDeckOf(node.id);
    const previousDeckId = input.useDefaultDeck && originalDeck !== DEFAULT_REVIEW_DECK_ID ? originalDeck : undefined;
    const change = this.repository.transaction(() => {
      if (previousDeckId) this.repository.zones.moveCards('review', [node.id], DEFAULT_REVIEW_DECK_ID);
      return this.setEnabled(node.id, true, input.memoryMode);
    });
    return { change, study: this.refreshSession(session), ...(previousDeckId ? { previousDeckId } : {}) };
  }
  undoReadingEnrollment(
    change: Parameters<StudyService['restoreEnabledBatch']>[0][number],
    sessionId?: string,
    previousDeckId?: string,
  ) {
    if (
      this.repository.getNode(change.id)?.kind !== 'cloze' ||
      (previousDeckId && this.reviewDeckOf(change.id) !== DEFAULT_REVIEW_DECK_ID)
    )
      throw Error(t('卡片的排程已变化，无法撤销。'));
    this.repository.transaction(() => {
      this.restoreEnabledBatch([change], true);
      if (previousDeckId) this.repository.zones.moveCards('review', [change.id], previousDeckId);
    });
    const session = sessionId ? this.findSession(sessionId) : null;
    if (!session || session.mode !== 'reading') return null;
    if (this.candidates(session).includes(change.id)) return this.focus(change.id, session.mode);
    return this.refreshSession(session);
  }

  setHold(id: string, hold: boolean) {
    setCardHold(this.enrollmentContext(), id, hold);
  }
  bury(id: string, mode?: Session['mode']): BuryChange {
    const change = buryCardRecord(this.enrollmentContext(), id);
    if (!mode) this.clearQueues();
    for (const session of Object.values(this.sessions)) {
      if (!session) continue;
      session.queue = session.queue.filter(queued => queued !== id);
      if (session.current !== id) continue;
      session.current = null;
      if (!mode) this.next(session);
    }
    this.invalidate();
    return change;
  }
  buryActive(input: Submission) {
    const session = this.requireSession(input.sessionId);
    const { node } = this.currentSubmission(session, input);
    const change = this.bury(node.id, session.mode);
    this.next(session);
    return { change, study: this.snapshotSession(session) };
  }

  pauseActive(input: Submission) {
    const session = this.requireSession(input.sessionId);
    const { node } = this.currentSubmission(session, input);
    const change = this.setEnabled(node.id, false);
    this.next(session);
    return { change, study: this.snapshotSession(session) };
  }

  undoPause(
    change: { id: string; before: Schedule; after: Schedule } | null,
    sessionId?: string,
  ): StudySnapshot | null {
    const session = sessionId ? this.findSession(sessionId) : this.selectedSession();
    if (!change) return session ? this.snapshotSession(session) : null;
    const stale = runUndoPause(this.repository, () => this.now(), change);
    this.invalidate();
    if (!session) return null;
    const result = this.focus(change.id, session.mode);
    if (stale) (result as StudySnapshot & { pauseUndoStale?: boolean }).pauseUndoStale = true;
    return result;
  }
  focus(id: string, mode?: SessionMode): StudySnapshot {
    const session = this.active(mode);
    const node = this.repository.getNode(id);
    if (!node || node.kind === 'folder') return this.snapshotSession(session);
    this.register(id);
    session.queue = session.queue.filter(queued => queued !== id);
    session.current = id;
    session.token = randomUUID();
    session.shownAt = this.now();
    return this.snapshotSession(session);
  }
  undoBury(change: BuryChange, sessionId: string): StudySnapshot | null {
    const { id } = change;
    runUndoBury(this.repository, () => this.now(), change);
    this.invalidate();
    const session = this.findSession(sessionId);
    if (!session) return null;
    const next = session.current === id ? null : session.current;
    session.queue = session.queue.filter(queued => queued !== id && queued !== next);
    if (next) session.queue.unshift(next);
    session.current = id;
    session.token = randomUUID();
    session.shownAt = this.now();
    return this.refreshSession(session);
  }
  unbury(id: string) {
    return unburyCard(this.enrollmentContext(), id);
  }
  setCardTag(id: string, tag: string, on: boolean) {
    runSetCardTag(
      this.repository,
      {
        setHold: (cid, flag) => this.setHold(cid, flag),
        bury: cid => {
          this.bury(cid);
        },
        unbury: cid => {
          this.unbury(cid);
        },
        invalidate: () => this.invalidate(),
      },
      id,
      tag,
      on,
    );
  }
  setPushEnabled(id: string, enabled: boolean) {
    setCardPushEnabled(this.enrollmentContext(), id, enabled);
  }
  setEnabledBatch(ids: string[], enabled: boolean) {
    return this.repository.transaction(() =>
      ids.flatMap(id => {
        const change = this.setEnabled(id, enabled);
        return change ? [change] : [];
      }),
    );
  }
  restoreEnabledBatch(changes: { id: string; before: Schedule; after: Schedule }[], preserveBurial = false) {
    runRestoreEnabledBatch(this.enrollmentContext(), changes, preserveBurial);
  }
  changeKind(id: string, kind: 'topic' | 'material' | 'cloze') {
    return changeCardKind(this.mutationContext(), id, kind);
  }
  nodeState(id: string) {
    return buildNodeState(this.repository, this.now(), cid => this.priority(cid), id);
  }

  leechLapses(id: string): number {
    return Number(
      this.repository
        .query('SELECT count(*) n FROM review_log WHERE node_id=? AND rating=1 AND undone_at IS NULL')
        .get(id)?.n || 0,
    );
  }
  counts(): Record<string, FolderCounts> {
    const now = this.now();
    this.cleanupBuriedTags(now);
    const dayStart = dayStartMs(now, this.settings.dayStartHour);
    if (this.statsCache?.dayStart === dayStart && now - this.statsCache.at < 15000) return this.statsCache.value;
    this.statsCache = { at: now, dayStart, ...computeCounts(this.statsContext()) };
    return this.statsCache.value;
  }
  folderCounts(): Record<string, FolderCounts> {
    const counts = this.counts();
    const available = availableByFolder(
      this.statsContext(),
      dailySlots(this.quotaContext(), 'all'),
      this.statsCache!.direct,
    );
    return Object.fromEntries(
      Object.entries(counts).map(([id, count]) => {
        const limit = available.get(id);
        return [id, limit ? { ...count, new: limit.new, review: limit.review, readingDue: limit.reading } : count];
      }),
    );
  }
  reviewDeckCounts() {
    const now = this.now();
    this.cleanupBuriedTags(now);
    const dayStart = dayStartMs(now, this.settings.dayStartHour);
    if (this.reviewCountsCache?.dayStart === dayStart && now - this.reviewCountsCache.at < 15000)
      return this.reviewCountsCache.value;
    const value = computeReviewDeckCounts(this.statsContext(), dailySlots(this.quotaContext(), 'cards'));
    this.reviewCountsCache = { at: now, dayStart, value };
    return value;
  }
  start(folderId?: string | null, mode?: StudySettings['studyMode']): StudySnapshot {
    if (mode && !['mixed', 'reading', 'cards'].includes(mode)) throw Error(t('复习模式无效。'));
    const activeMode = mode === 'reading' ? 'reading' : 'cards';
    if (folderId && isReviewDeckId(folderId)) return this.startDeck(folderId, activeMode);
    return this.startSession(activeMode, null);
  }
  startDeck(folderId: string, mode: SessionMode = 'cards'): StudySnapshot {
    if (
      typeof folderId !== 'string' ||
      !this.profiles.folders.has(folderId) ||
      (mode === 'reading' && isReviewDeckId(folderId))
    )
      throw Error(t('牌组不存在。'));
    return this.startSession(mode, folderId);
  }
  /** 筛选牌组 / 考前突击：按标签、牌组或错题临时抽卡复习，不改动卡片原属牌组。 */
  startFiltered(
    filter: { tag?: string; deckId?: string | null; onlyDue?: boolean; onlyLapsed?: boolean; limit?: number } = {},
  ): StudySnapshot {
    const now = this.now();
    const limit = Math.max(1, Math.min(500, Math.floor(Number(filter.limit) || 50)));
    const conditions = ['n.deleted_at IS NULL', "n.kind='cloze'", 'r.enabled=1'];
    const args: Array<string | number> = [];
    if (filter.tag?.trim()) {
      conditions.push('EXISTS (SELECT 1 FROM node_tags t WHERE t.node_id=n.id AND t.tag=?)');
      args.push(filter.tag.trim());
    }
    if (filter.deckId && isReviewDeckId(filter.deckId)) {
      conditions.push(inReviewDeck);
      args.push(filter.deckId);
    }
    if (filter.onlyDue) {
      conditions.push('r.due_at<=?');
      args.push(now);
    }
    if (filter.onlyLapsed) {
      conditions.push('r.lapses>0');
    }
    const rows = this.repository
      .query(
        `SELECT n.id
         FROM nodes n
         JOIN review_cards r ON r.node_id=n.id
         WHERE ${conditions.join(' AND ')}
         ORDER BY r.lapses DESC, r.due_at ASC, n.position ASC
         LIMIT ?`,
      )
      .all(...args, limit) as Array<{ id: string }>;
    const queue = rows.map(row => String(row.id));
    const session: Session = {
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
      dayStart: dayStartMs(now, this.settings.dayStartHour),
    };
    this.sessions.cards = session;
    this.currentMode = 'cards';
    return this.snapshotSession(session);
  }
  private startSession(mode: SessionMode, folderId: string | null): StudySnapshot {
    const now = this.now();
    const session: Session = {
      id: randomUUID(),
      mode,
      folderId,
      queue: [],
      current: null,
      token: '',
      completed: 0,
      history: [],
      submitted: new Set(),
      shownAt: now,
      postponed: 0,
      dayStart: dayStartMs(now, this.settings.dayStartHour),
    };
    this.sessions[mode] = session;
    this.currentMode = mode;
    this.next(session);
    return this.snapshotSession(session);
  }

  private ensureSessionDay(session: Session): void {
    const now = this.now();
    const today = dayStartMs(now, this.settings.dayStartHour);
    if (session.dayStart === today) return;
    session.dayStart = today;
    session.queue = [];
    this.cleanupBuriedTags(now);
    this.invalidate();
  }
  stop(mode?: SessionMode) {
    const session = this.selectedSession(mode);
    if (session) this.sessions[session.mode] = null;
    return true;
  }
  refreshIfActive(sessionId: string): StudySnapshot | null {
    const session = this.findSession(sessionId);
    return session ? this.refreshSession(session) : null;
  }

  refresh(mode?: SessionMode): StudySnapshot | null {
    const session = this.selectedSession(mode);
    return session ? this.refreshSession(session) : null;
  }
  private refreshSession(session: Session): StudySnapshot {
    this.ensureSessionDay(session);
    if (session.current) {
      const node = this.repository.getNode(session.current),
        row = node ? this.stateRow(node, session.mode) : null;
      const ready = node ? this.ready(node.id, session.mode) : 0;
      const now = this.now();

      const stale = !!row && (Number(row.buried_until || 0) > now || Number(row.due_at) > now + this.learnAheadMs());
      const blocked = session.mode === 'cards' && !!node && this.blockedCards().ids.has(node.id);
      if (
        stale ||
        !node ||
        !this.matchesMode(node, session, row) ||
        !ready ||
        !row?.enabled ||
        blocked ||
        !hasDailyQuota(
          this.quotaContext(session),
          this.quotaDeck(node, session, row),
          Number(row.stage),
          undefined,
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
  private selectedSession(mode?: SessionMode): Session | null {
    return mode
      ? this.sessions[mode]
      : (this.sessions[this.currentMode] ?? this.sessions.cards ?? this.sessions.reading);
  }
  private active(mode?: SessionMode): Session {
    const session = this.selectedSession(mode);
    if (!session) throw Error(t('当前没有进入复习。'));
    return session;
  }
  private findSession(id: string): Session | null {
    return Object.values(this.sessions).find(session => session?.id === id) ?? null;
  }
  private requireSession(id: string): Session {
    const session = this.findSession(id);
    if (!session) throw Error(t('复习会话已改变。'));
    return session;
  }
  private quotaDeck(node: Material, session: Session, row: Row): string | null {
    return session.mode === 'cards' ? String(row.review_deck_id) : node.folderId;
  }
  private matchesMode(node: Material, session: Session, row?: Row | null) {
    if (session.mode === 'reading') {
      if (
        node.kind === 'folder' ||
        (node.kind === 'cloze' &&
          this.repository.query('SELECT enabled FROM review_cards WHERE node_id=?').get(node.id)?.enabled)
      )
        return false;
    } else if (node.kind !== 'cloze') return false;
    if (!session.folderId) return true;
    const scopeId =
      session.mode === 'cards' && isReviewDeckId(session.folderId)
        ? typeof row?.review_deck_id === 'string'
          ? row.review_deck_id
          : null
        : node.folderId;
    for (let id = scopeId; id; id = this.profiles.folders.get(id)?.parentId ?? null) {
      if (id === session.folderId) return this.profiles.folders.has(id);
    }
    return false;
  }
  private ready(id: string, mode: SessionMode) {
    return this.repository
      .query(`SELECT ${mode === 'cards' ? 'study_ready' : 'push_ready'} ready FROM nodes WHERE id=?`)
      .get(id)?.ready;
  }
  private stateRow(node: Material, mode: SessionMode): Row | undefined {
    return this.repository
      .query(`SELECT * FROM ${mode === 'cards' ? 'review_cards' : 'reading_state'} WHERE node_id=?`)
      .get(node.id) as Row | undefined;
  }
  private priority(id: string): number {
    return pushPriority(this.pushContext(), id);
  }

  private pushContext(): PushContext {
    return { repository: this.repository, settings: this.settings };
  }
  setReadingPosition(id: string, position: number): void {
    setReadingPosition(this.repository, id, position);
  }
  cardInfo(input: { id: string; offset?: number; horizon?: number }) {
    return cardInfo(this.statsContext(), input);
  }
  statistics(input: Parameters<typeof statistics>[1] = {}) {
    return statistics(this.statsContext(), input);
  }

  readingStatistics(input: Parameters<typeof readingStatistics>[1] = {}) {
    this.counts();
    const context = this.statsContext();
    const available = availableByFolder(context, dailySlots(this.quotaContext(), 'all'), this.statsCache!.direct);
    const result = readingStatistics(context, input);
    return {
      ...result,
      summary: { ...result.summary, availableToday: available.get(input.folderId ?? null)?.reading ?? 0 },
    };
  }
  async simulateWorkload(folderId: string | null) {
    return simulateWorkload(this.statsContext(), folderId);
  }
  private card(row: Row): DefaultSchedulerCard<'FSRS-7'> {
    if (!/^ts-fsrs\/6\.0\.0:FSRS-[67]$/.test(String(row.algorithm_version)))
      throw Error(t('这张卡片的复习数据来自其他算法版本，需要迁移后使用。'));
    const state = JSON.parse(String(row.state));

    const card = {
      ...state,
      stabilityFast: state.stabilityFast ?? state.stability,
      dueAt: new Date(state.dueAt),
      lastReviewAt: state.lastReviewAt ? new Date(state.lastReviewAt) : null,
    };
    if (!Number.isFinite(card.dueAt.getTime()) || (card.lastReviewAt && !Number.isFinite(card.lastReviewAt.getTime())))
      throw Error(t('复习日期无效。'));
    return card as DefaultSchedulerCard<'FSRS-7'>;
  }

  private quotaContext(session?: Session): QuotaContext {
    return {
      repository: this.repository,
      settings: this.settings,
      profiles: this.profiles,
      now: () => this.now(),
      active: () => session ?? this.active(),
    };
  }

  private statsContext(): StatsContext {
    return {
      repository: this.repository,
      profiles: this.profiles,
      settings: this.settings,
      now: () => this.now(),
      learnAheadMs: () => this.learnAheadMs(),
      blockedJson: () => this.blockedCards().json,
      card: row => this.card(row),
      schedulerForDeck: id => this.schedulerForDeck(id),
      prerequisites: id => this.prerequisites(id),
      leechLapses: id => this.leechLapses(id),
      schedulerFor: settings => StudyService.schedulerFor(settings),
    };
  }
  private sessionViewDeps(): SessionViewDeps {
    return {
      repository: this.repository,
      profiles: this.profiles,
      settings: this.settings,
      now: () => this.now(),
      learnAheadMs: () => this.learnAheadMs(),
      blockedCards: () => this.blockedCards(),
      ensureSessionDay: session => this.ensureSessionDay(session as Session),
      cleanupBuriedTags: now => this.cleanupBuriedTags(now),
      quotaContext: session => this.quotaContext(session as Session | undefined),
      statsContext: () => this.statsContext(),
      gradeContext: () => this.gradeContext(),
      pushContext: () => this.pushContext(),
      counts: () => this.counts(),
      statsCacheTotal: () => this.statsCache!.total,
      statsCacheDirect: () => this.statsCache!.direct,
      candidates: session => this.candidates(session as Session),
      stateRow: (node, mode) => this.stateRow(node, mode),
      ready: (id, mode) => this.ready(id, mode),
      matchesMode: (node, session, row) => this.matchesMode(node, session as Session, row),
      quotaDeck: (node, session, row) => this.quotaDeck(node, session as Session, row),
      priority: id => this.priority(id),
      lastGradedId: () => this.lastGraded?.id,
    };
  }
  private queueContext(session: Session): QueueContext {
    return {
      ...this.quotaContext(session),
      blockedJson: () => this.blockedCards().json,
      card: row => this.card(row),
      deckScheduler: id => this.schedulerForDeck(id),
    };
  }
  private candidates(session: Session): string[] {
    return buildQueue(this.queueContext(session));
  }
  private lastGraded: { id: string; at: number } | null = null;
  private learnAheadMs() {
    const minutes = Number(this.settings.learnAheadMinutes ?? 20);
    return Number.isFinite(minutes) && minutes > 0 ? minutes * 60000 : 0;
  }
  private next(session: Session) {
    advanceSessionNext(this.sessionViewDeps(), session);
  }
  snapshot(mode?: SessionMode): StudySnapshot {
    return this.snapshotSession(this.active(mode));
  }
  private snapshotSession(session: Session): StudySnapshot {
    return buildSessionSnapshot(this.sessionViewDeps(), session);
  }
  private currentSubmission(session: Session, input: Submission) {
    if (session.id !== input.sessionId) throw Error(t('复习会话已改变。'));
    if (!session.current || input.token !== session.token) throw Error(t('这张卡片已经提交。'));
    const node = this.repository.getNode(session.current),
      before = node ? this.stateRow(node, session.mode) : null;
    if (!node || !this.matchesMode(node, session, before)) throw Error(t('卡片已删除、类型已改变或移出了当前牌组。'));
    if (session.mode === 'cards' && this.blockedCards().ids.has(node.id))
      throw Error(t('先修卡尚未掌握，请刷新队列。'));
    if (!this.ready(node.id, session.mode)) throw Error(t('请先补全卡片内容，再继续。'));
    if (!before || before.revision !== input.revision || !before.enabled) throw Error(t('复习状态已改变，请刷新。'));
    return { node, before };
  }
  againDependents(input: Submission): AgainChildCandidate[] {
    const session = this.requireSession(input.sessionId);
    if (session.mode !== 'cards') throw Error(t('请在检测卡复习中操作。'));
    const { node } = this.currentSubmission(session, input);
    return this.againCandidates(node.id);
  }
  recordForgotten(id: string): string {
    return runRecordForgotten(
      {
        repository: this.repository,
        now: () => this.now(),
        stateRow: (n, m) => this.stateRow(n, m),
        ready: (cid, m) => this.ready(cid, m),
        hasLastReview: row => Boolean(this.card(row).lastReviewAt),
        operationState: (cid, row) => this.operationState(cid, row),
        applyFsrsGrade: (n, b, r, at, ev, det) => this.applyFsrsGrade(n, b, r, at, ev, det),
        logOperation: (cid, ev, sid, k, at, b, a) => this.logOperation(cid, ev, sid, k, at, b, a),
        clearQueues: () => this.clearQueues(),
        invalidate: () => this.invalidate(),
      },
      id,
    );
  }
  resetMemory(id: string) {
    return resetCardMemory(this.mutationContext(), id);
  }
  clearMemoryHistory(id: string) {
    return clearCardMemoryHistory(this.mutationContext(), id);
  }
  private againCandidates(id: string): AgainChildCandidate[] {
    return listAgainCandidates(this.repository, this.dependencies.prerequisites(id));
  }
  private checkedAgainChildren(id: string, selection: AgainChildSelection[]) {
    return resolveCheckedAgainChildren(this.repository, this.dependencies.prerequisites(id), selection, (n, m) =>
      this.stateRow(n, m),
    );
  }
  private operationState(id: string, row: Row) {
    return {
      ...row,
      _leech: !!this.repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='leech'").get(id),
      _push: this.repository.query('SELECT * FROM reading_state WHERE node_id=?').get(id),
    };
  }
  private logOperation(
    id: string,
    eventId: string,
    sessionId: string,
    kind: 'fsrs' | 'reading',
    now: number,
    before: Row,
    after: Row,
  ) {
    this.repository
      .query(
        'INSERT INTO study_operations(event_id,session_id,node_id,kind,reviewed_at,before_state,after_state) VALUES(?,?,?,?,?,?,?)',
      )
      .run(eventId, sessionId, id, kind, now, JSON.stringify(before), JSON.stringify(this.operationState(id, after)));
    appendSyncOp(this.repository, 'study', eventId);
  }
  private buryRelated(node: Material, now: number) {
    return buryRelatedCards(this.enrollmentContext(), node, now);
  }
  private loadBalanceAdjust(presetKey: string, stage: unknown, enabled: unknown, dueAt: unknown, delta: number) {
    this.scheduling.adjust(presetKey, stage, enabled, dueAt, delta);
  }
  private reviewIntervalDays(
    node: Material,
    reviewDeckId: string,
    raw: number,
    minimum: number,
    maximum: number,
    now: number,
    reps: number,
  ): number {
    return this.scheduling.reviewIntervalDays(node, reviewDeckId, raw, minimum, maximum, now, reps);
  }
  private gradeContext(): GradeContext {
    return {
      repository: this.repository,
      settings: this.settings,
      profiles: this.profiles,
      card: row => this.card(row),
      schedulerForDeck: id => this.schedulerForDeck(id),
      reviewIntervalDays: (node, deckId, raw, minimum, maximum, now, reps) =>
        this.reviewIntervalDays(node, deckId, raw, minimum, maximum, now, reps),
      loadBalanceAdjust: (presetKey, stage, enabled, dueAt, delta) =>
        this.loadBalanceAdjust(presetKey, stage, enabled, dueAt, delta),
    };
  }
  private applyFsrsGrade(
    node: Material,
    before: Row,
    rating: 1 | 2 | 3 | 4,
    now: number,
    eventId: string,
    details: Record<string, unknown>,
  ) {
    applyFsrsGrade(this.gradeContext(), { node, before, rating, now, eventId, details });
  }
  grade(
    input: Submission & {
      rating?: 1 | 2 | 3 | 4;
      action?: 'read' | 'later' | 'soon' | 'dismiss';
      position?: number;
      againChildren?: AgainChildSelection[];
    },
  ): StudySnapshot {
    const session = this.requireSession(input.sessionId);
    if (session.submitted.has(input.token)) return this.snapshotSession(session);
    const { node, before } = this.currentSubmission(session, input);
    return runGradeSubmission(
      {
        repository: this.repository,
        now: () => this.now(),
        hasQuota: (n, s, b) =>
          hasDailyQuota(
            this.quotaContext(s as Session),
            this.quotaDeck(n, s as Session, b),
            Number(b.stage),
            undefined,
            Number(b.due_at),
            Number(b.day_learning || 0),
          ),
        checkedAgainChildren: (id, sel) => this.checkedAgainChildren(id, sel),
        operationState: (id, row) => this.operationState(id, row),
        applyFsrsGrade: (n, b, r, at, ev, det) => this.applyFsrsGrade(n, b, r, at, ev, det),
        logOperation: (id, ev, sid, k, at, b, a) => this.logOperation(id, ev, sid, k, at, b, a),
        stateRow: (n, m) => this.stateRow(n, m),
        buryRelated: (n, at) => this.buryRelated(n, at),
        pushContext: () => this.pushContext(),
        invalidate: () => this.invalidate(),
        setLastGraded: entry => {
          this.lastGraded = entry;
        },
        next: s => this.next(s as Session),
        snapshotSession: s => this.snapshotSession(s as Session),
      },
      session,
      node,
      before,
      input,
    );
  }

  unqueue(id: string): StudySnapshot {
    const session = this.active('reading');
    const displaced = session.current;
    session.queue = session.queue.filter(queued => queued !== id);
    if (displaced && displaced !== id) session.queue.unshift(displaced);
    session.current = id;
    session.submitted.delete(session.token);
    this.invalidate();
    return this.snapshotSession(session);
  }
  undo(): StudySnapshot;
  undo(eventId: string | undefined, sessionId?: string): StudySnapshot | null;
  undo(requestedId?: string, sessionId?: string): StudySnapshot | null {
    const selected = sessionId ? this.requireSession(sessionId) : this.selectedSession();
    const requested = requestedId ?? (selected ?? this.active()).history.at(-1);
    if (!requested) throw Error(t('没有可撤销的复习。'));
    return runUndoSubmission(
      {
        repository: this.repository,
        now: () => this.now(),
        findSession: id => this.findSession(id),
        sessionByMode: m => this.sessions[m],
        invalidate: () => this.invalidate(),
        matchesMode: (n, s, r) => this.matchesMode(n, s as Session, r),
        stateRow: (n, m) => this.stateRow(n, m),
        blockedIds: () => this.blockedCards().ids,
        snapshotSession: s => this.snapshotSession(s as Session),
        refreshSession: s => this.refreshSession(s as Session),
      },
      requested,
      sessionId,
    );
  }
}
