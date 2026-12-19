/** 自治管理学习设置、牌组继承配置、FSRS 调度器实例池与串行更新锁。 */
import { randomUUID } from 'node:crypto';
import { wrapFsrs6Scheduler } from '../../core/fsrs6-f32';
import { dayStartMs } from '../../core/study-day';
import { t } from '../../core/i18n';
import type { summarizeReschedulePreview } from '../../core/reschedule-preview';
import { DefaultScheduler, type Steps } from 'ts-fsrs';
import { migrateFSRS6Parameters } from 'ts-fsrs/models/fsrs-6';
import { isReviewDeckId, type Material } from '../../core/model';
import {
  DEFAULT_SETTINGS,
  normalizeReviewOverrides,
  normalizeSettings,
  normalizeShortcuts,
  type ReviewSettings,
  type StudySettings,
} from '../../core/settings';
import type { Repository } from '../../core/model';
import { DeckProfiles, profileKey } from '../../folders/decks';
import { loadBalanceStamp, deleteDeckSettingsOverrides, saveDeckSettingsOverrides } from '../store';
import type { FsrsScheduler } from './fsrs-adapter';
import { LoadBalancer, type ReviewIntervalRequest, type ReviewIntervalResolution } from './load-balancer';

type ProposedUpdate =
  | { scope: 'global'; settings: unknown; shortcuts: unknown }
  | { scope: 'deck'; folderId: string; overrides: unknown };
type BatchCandidate = Pick<ReviewSettings, 'fsrsVersion' | 'fsrsWeights'> & { folderId: string | null };
type Plan = { summary: ReturnType<typeof summarizeReschedulePreview>; apply(at: number): void };

const staleMessage = '预览已失效，请重新预览。';
export class DeckSchedulerPool {
  private pending?: { token: string; scope: ProposedUpdate['scope']; commit(): string | null };

  private profiles!: DeckProfiles;
  private profileUpdates: Promise<unknown> = Promise.resolve();
  private readonly schedulers = new Map<string, FsrsScheduler>();
  readonly loadBalancer: LoadBalancer;

  constructor(
    private readonly repository: Repository,
    private settings: StudySettings,
    private readonly now: () => number,
  ) {
    this.loadBalancer = new LoadBalancer(
      repository,
      () => this.settings,
      (folder: string | null) => profileKey(this.profiles.resolve(folder)),
      deckId => this.resolveDeck(deckId).easyDays,
    );
  }

  static async createScheduler(settings: ReviewSettings): Promise<FsrsScheduler> {
    const version = settings.fsrsVersion || 'FSRS-6';
    const weights = settings.fsrsWeights?.length
      ? version === 'FSRS-6'
        ? migrateFSRS6Parameters(settings.fsrsWeights)
        : settings.fsrsWeights
      : undefined;
    const scheduler = await DefaultScheduler({
      version,
      desiredRetention: settings.desiredRetention,
      ...(weights ? { weights } : {}),
      maximumInterval: settings.maximumInterval,
      enableShortTerm: settings.enableShortTerm,
      enableFuzz: false,
      learningSteps: settings.enableShortTerm ? ((settings.learningSteps || ['1m', '10m']) as Steps) : [],
      relearningSteps: settings.enableShortTerm ? ((settings.relearningSteps || ['10m']) as Steps) : [],
      allowModelOverride: false,
    });
    return version === 'FSRS-6' ? wrapFsrs6Scheduler(scheduler, weights) : scheduler;
  }

  private async prepareProfiles(profiles: DeckProfiles): Promise<void> {
    for (const value of profiles.all()) {
      const key = profileKey(value);
      if (!this.schedulers.has(key)) this.schedulers.set(key, await DeckSchedulerPool.createScheduler(value));
    }
  }

  private serializeUpdate<T>(update: () => Promise<T>): Promise<T> {
    const result = this.profileUpdates.then(update);
    this.profileUpdates = result.catch(() => undefined);
    return result;
  }

  private changedDecks(profiles: DeckProfiles): string[] {
    return [...profiles.folders.keys()].filter(
      id => isReviewDeckId(id) && profileKey(this.profiles.resolve(id)) !== profileKey(profiles.resolve(id)),
    );
  }

  private schedulerSettingsChanged(profiles: DeckProfiles): boolean {
    return [null, ...profiles.folders.keys()].some(
      id => profileKey(this.profiles.resolve(id)) !== profileKey(profiles.resolve(id)),
    );
  }

  getSettings(): StudySettings {
    return this.settings;
  }

  getProfiles(): DeckProfiles {
    return this.profiles;
  }

  config() {
    return {
      ...(this.repository.ascendingTodoPriority ? { ascendingTodoPriority: true } : {}),
      settings: this.settings,
      shortcuts: normalizeShortcuts(this.repository.getSetting('shortcuts'), true),
      algorithm: 'ts-fsrs/6.0.0:' + this.settings.fsrsVersion,
    };
  }

  deckConfig(folderId: string) {
    return this.profiles.configuration(folderId);
  }

  resolveDeck(folderId: string | null): ReviewSettings {
    return this.profiles?.resolve(folderId) ?? this.settings;
  }

  presetKeyFor(folderId: string | null): string {
    return profileKey(this.profiles.resolve(folderId));
  }

  schedulerForDeck(folderId: string | null): FsrsScheduler {
    return this.schedulers.get(profileKey(this.profiles.resolve(folderId)))!;
  }

  invalidateLoadBalancer(): void {
    this.loadBalancer.invalidate();
  }

  adjustLoadBalance(presetKey: string, stage: unknown, enabled: unknown, dueAt: unknown, delta: number): void {
    this.loadBalancer.adjust(presetKey, stage, enabled, dueAt, delta);
  }

  reviewIntervalDays(
    node: Material,
    reviewDeckId: string,
    algorithmIntervalDays: number,
    minimumDays: number,
    maximumDays: number,
    now: number,
    reps: number,
  ): number {
    return this.loadBalancer.reviewIntervalDays(
      node,
      reviewDeckId,
      algorithmIntervalDays,
      minimumDays,
      maximumDays,
      now,
      reps,
    );
  }

  resolveReviewInterval(
    nodeId: string,
    reviewDeckId: string,
    request: ReviewIntervalRequest,
  ): ReviewIntervalResolution {
    return this.loadBalancer.resolveReviewInterval(nodeId, reviewDeckId, request);
  }

  reloadHierarchy(onApplied?: () => void): Promise<void> {
    this.loadBalancer.invalidate();
    return this.serializeUpdate(async () => {
      const profiles = new DeckProfiles(this.repository, this.settings);
      await this.prepareProfiles(profiles);
      this.profiles = profiles;
      this.loadBalancer.invalidate();
      onApplied?.();
    });
  }

  private writeSettings(
    settings: StudySettings,
    shortcuts: ReturnType<typeof normalizeShortcuts>,
    now: number,
    profiles: DeckProfiles,
  ) {
    this.repository.setSetting('studySettings', settings);
    this.repository.setSetting('shortcuts', { ...shortcuts, creationShortcutVersion: 1 });
    this.repository.setSetting('fontSize', settings.fontSize);
    this.repository.setSetting('theme', settings.theme);
    this.repository.recordSyncedSettingChanges(this.settings, settings, now);
    if (this.settings.defaultFolderName !== settings.defaultFolderName) {
      // 目录名称与全文索引共用本次确认事务。只改尚未发布的配置快照中的标题。
      this.repository.renameDefaultFolder(settings.defaultFolderName);
      const folder = profiles.folders.get('folder:unfiled');
      if (folder) profiles.folders.set(folder.id, { ...folder, title: settings.defaultFolderName });
    }
  }

  private writeOverrides(id: string, overrides: Partial<ReviewSettings> | null, now: number) {
    if (overrides) saveDeckSettingsOverrides(this.repository, id, JSON.stringify(overrides), now);
    else deleteDeckSettingsOverrides(this.repository, id);
  }

  previewUpdate(
    proposed: ProposedUpdate,
    plan: (pool: DeckSchedulerPool, folderId: string | null, now: number, decks: string[]) => Plan,
  ) {
    const input = structuredClone(proposed);
    return this.serializeUpdate(async () => {
      this.pending = undefined;
      const stamp = loadBalanceStamp(this.repository);
      const prior = this.profiles;
      const settings = input.scope === 'global' ? normalizeSettings(input.settings) : this.settings;
      const shortcuts = input.scope === 'global' ? normalizeShortcuts(input.shortcuts) : null;
      const deck =
        input.scope === 'deck'
          ? {
              folderId: input.folderId,
              overrides: normalizeReviewOverrides(input.overrides, !this.repository.ascendingTodoPriority),
            }
          : undefined;
      if (deck) prior.configuration(deck.folderId);
      if (!settings.rescheduleOnChange || (deck && !isReviewDeckId(deck.folderId))) return null;
      const draft = new DeckSchedulerPool(this.repository, settings, this.now);
      const profiles = new DeckProfiles(this.repository, settings, deck);
      if (deck) profiles.configuration(deck.folderId);
      const decks = this.changedDecks(profiles);
      if (!decks.length) return null;
      draft.profiles = profiles;
      await draft.prepareProfiles(profiles);
      const now = this.now(),
        day = dayStartMs(now, settings.dayStartHour);
      const check = (at: number) => {
        if (
          prior !== this.profiles ||
          stamp !== loadBalanceStamp(this.repository) ||
          dayStartMs(at, settings.dayStartHour) !== day
        )
          throw Error(t(staleMessage));
      };
      check(now);
      const { summary, apply } = plan(draft, deck?.folderId ?? null, now, decks);
      check(this.now());
      const token = randomUUID();
      this.pending = {
        token,
        scope: input.scope,
        commit: () => {
          this.repository.transaction(() => {
            const at = this.now();
            check(at);
            if (deck) this.writeOverrides(deck.folderId, deck.overrides, at);
            else if (shortcuts) this.writeSettings(settings, shortcuts, at, profiles);
            apply(at);
          });
          // 提交成功才切换生效配置与调度器，写入异常时原会话和缓存保持原状。
          this.settings = settings;
          this.profiles = profiles;
          for (const [key, scheduler] of draft.schedulers) this.schedulers.set(key, scheduler);
          this.loadBalancer.invalidate();
          return deck?.folderId ?? null;
        },
      };
      return { token, summary };
    });
  }

  cancelPreview(token: string): boolean {
    if (!this.pending || this.pending.token !== token) return false;
    this.pending = undefined;
    return true;
  }

  confirmUpdate(token: string, scope: 'global', applied: () => void): Promise<ReturnType<DeckSchedulerPool['config']>>;
  confirmUpdate(
    token: string,
    scope: 'deck',
    applied: () => void,
  ): Promise<ReturnType<DeckSchedulerPool['deckConfig']>>;
  confirmUpdate(token: string, scope: ProposedUpdate['scope'], applied: () => void) {
    return this.serializeUpdate(async () => {
      const saved = this.pending;
      if (!saved || saved.token !== token || saved.scope !== scope) throw Error(t(staleMessage));
      this.pending = undefined;
      const id = saved.commit();
      applied();
      return id ? this.deckConfig(id) : this.config();
    });
  }

  // 只在最终继承关系上统一计算一次。归属按采用参数的最近祖先确定，不能把无关的局部覆盖当权重覆盖。
  planBatch<Change>(
    candidates: BatchCandidate[],
    plan: (pool: DeckSchedulerPool, folderId: null, now: number, decks: string[]) => Plan & { changes: Change[] },
  ) {
    const proposals = structuredClone(candidates);
    return this.serializeUpdate(async () => {
      if (!this.settings.rescheduleOnChange) throw Error(t(staleMessage));
      const stamp = loadBalanceStamp(this.repository);
      const prior = this.profiles;
      const adopted = new Set<string | null>();
      const overrides = [];
      let settings = this.settings;
      for (const { folderId, fsrsVersion, fsrsWeights } of proposals) {
        if (adopted.has(folderId) || prior.resolve(folderId).fsrsVersion !== fsrsVersion) throw Error(t(staleMessage));
        adopted.add(folderId);
        if (folderId === null) {
          settings = normalizeSettings({ ...settings, fsrsVersion, fsrsWeights });
        } else {
          if (!isReviewDeckId(folderId)) throw Error(t(staleMessage));
          const current = prior.configuration(folderId);
          overrides.push({
            folderId,
            overrides: normalizeReviewOverrides({ ...current.overrides, fsrsVersion, fsrsWeights }),
          });
        }
      }
      const draft = new DeckSchedulerPool(this.repository, settings, this.now);
      const profiles = new DeckProfiles(this.repository, settings, overrides);
      draft.profiles = profiles;
      await draft.prepareProfiles(profiles);
      const decks = this.changedDecks(profiles);
      const owners = decks.map(deckId => {
        let folderId: string | null = deckId;
        while (folderId !== null && !adopted.has(folderId)) folderId = profiles.folders.get(folderId)?.parentId ?? null;
        if (!adopted.has(folderId)) throw Error(t(staleMessage));
        return { deckId, folderId };
      });
      const now = this.now();
      const { summary, changes } = plan(draft, null, now, decks);
      if (
        prior !== this.profiles ||
        loadBalanceStamp(this.repository) !== stamp ||
        dayStartMs(now, settings.dayStartHour) !== dayStartMs(this.now(), settings.dayStartHour)
      )
        throw Error(t(staleMessage));
      return { summary, changes, owners };
    });
  }

  // 参数和断点在同一事务中落库。异步创建调度器完成后仍须在写锁内复核训练依据。
  saveOptimization(
    id: string | null,
    weights: number[],
    verify: () => void,
    checkpoint: (effective: ReviewSettings) => void,
    applied: () => void,
    batch?: { fsrsVersion: ReviewSettings['fsrsVersion']; apply(at: number): void },
  ) {
    return this.serializeUpdate(async () => {
      if (this.settings.rescheduleOnChange !== Boolean(batch)) throw Error(t(staleMessage));
      if (
        batch &&
        ((id !== null && !isReviewDeckId(id)) || this.profiles.resolve(id).fsrsVersion !== batch.fsrsVersion)
      )
        throw Error(t(staleMessage));
      const settings = id ? this.settings : normalizeSettings({ ...this.settings, fsrsWeights: weights });
      const current = id ? this.profiles.configuration(id) : null;
      const overrides = current
        ? normalizeReviewOverrides({
            ...current.overrides,
            fsrsVersion: current.effective.fsrsVersion,
            fsrsWeights: weights,
          })
        : null;
      const profiles = new DeckProfiles(this.repository, settings, id ? { folderId: id, overrides } : undefined);
      const draft = new DeckSchedulerPool(this.repository, settings, this.now);
      for (const value of profiles.all()) {
        const key = profileKey(value);
        const existing = this.schedulers.get(key);
        if (existing) draft.schedulers.set(key, existing);
      }
      await draft.prepareProfiles(profiles);
      const effective = id ? profiles.resolve(id) : settings;
      if (JSON.stringify(effective.fsrsWeights) !== JSON.stringify(weights)) throw Error(t(staleMessage));
      this.repository.transaction(() => {
        verify();
        const at = this.now();
        if (id) this.writeOverrides(id, overrides, at);
        else this.writeSettings(settings, this.config().shortcuts, at, profiles);
        batch?.apply(at);
        checkpoint(effective);
      });
      for (const [key, scheduler] of draft.schedulers) this.schedulers.set(key, scheduler);
      this.settings = settings;
      this.profiles = profiles;
      this.loadBalancer.invalidate();
      applied();
    });
  }

  saveDeckConfig(
    input: { folderId: string; overrides: unknown },
    onAfterUpdate?: (rescheduleDeckId: string | null) => void,
    requirePreview = false,
  ) {
    return this.serializeUpdate(async () => {
      this.profiles.configuration(input.folderId);
      const overrides = normalizeReviewOverrides(input.overrides, !this.repository.ascendingTodoPriority);
      const profiles = new DeckProfiles(this.repository, this.settings, { folderId: input.folderId, overrides });
      await this.prepareProfiles(profiles);
      const reschedule =
        this.settings.rescheduleOnChange && isReviewDeckId(input.folderId) && this.changedDecks(profiles).length > 0;
      if (requirePreview && reschedule) throw Error(t(staleMessage));
      this.writeOverrides(input.folderId, overrides, this.now());
      this.profiles = profiles;
      this.loadBalancer.invalidate();
      onAfterUpdate?.(reschedule ? input.folderId : null);
      return profiles.configuration(input.folderId);
    });
  }

  saveConfig(
    input: { settings: unknown; shortcuts: unknown },
    onAfterUpdate?: (rescheduleAll: boolean) => void,
    requirePreview = false,
  ) {
    return this.serializeUpdate(async () => {
      const settings = normalizeSettings(input.settings);
      const shortcuts = normalizeShortcuts(input.shortcuts);
      const profiles = new DeckProfiles(this.repository, settings);
      await this.prepareProfiles(profiles);
      const now = this.now();
      // 全部复习牌组已覆盖此参数时，预览返回 null，后续普通保存也不能触发隐式重排。
      const reschedule = settings.rescheduleOnChange && this.changedDecks(profiles).length > 0;
      // 在串行更新内复核，避免预览返回空后其他窗口改动配置导致静默重排。
      if (requirePreview && reschedule) throw Error(t(staleMessage));
      this.repository.transaction(() => this.writeSettings(settings, shortcuts, now, profiles));
      this.settings = settings;
      this.profiles = profiles;
      this.loadBalancer.invalidate();
      onAfterUpdate?.(reschedule);
      return this.config();
    });
  }

  async reloadSettings(onReloaded?: (rescheduleAll: boolean) => void) {
    const stored = this.repository.getSetting('studySettings') as Partial<StudySettings> | null;
    const settings = normalizeSettings({
      ...DEFAULT_SETTINGS,
      ...(stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}),
      fontSize: Number(this.repository.getSetting('fontSize')) || DEFAULT_SETTINGS.fontSize,
      theme: (this.repository.getSetting('theme') as StudySettings['theme']) || DEFAULT_SETTINGS.theme,
    });
    const profiles = new DeckProfiles(this.repository, settings);
    await this.prepareProfiles(profiles);
    const reschedule = settings.rescheduleOnChange && this.schedulerSettingsChanged(profiles);
    this.settings = settings;
    this.profiles = profiles;
    this.loadBalancer.invalidate();
    onReloaded?.(reschedule);
    return this.config();
  }

  applySyncedSettings<T>(
    apply: () => T,
    changed: (result: T) => boolean,
    onReloaded?: (rescheduleAll: boolean) => void,
  ): Promise<T> {
    return this.serializeUpdate(async () => {
      const result = apply();
      if (changed(result)) {
        await this.reloadSettings(onReloaded);
      }
      return result;
    });
  }
}
