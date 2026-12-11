/** 自治管理学习设置、牌组继承配置、FSRS 调度器实例池与串行更新锁。 */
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
import type { Repository } from '../../data/database';
import { DeckProfiles, profileKey } from '../../folders/decks';
import { deleteDeckSettingsOverrides, saveDeckSettingsOverrides } from '../store';
import type { FsrsScheduler } from './fsrs-adapter';
import { LoadBalancer } from './load-balancer';

export class DeckSchedulerPool {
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
    );
  }

  static createScheduler(settings: ReviewSettings): Promise<FsrsScheduler> {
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
      learningSteps: settings.enableShortTerm ? ((settings.learningSteps || ['1m', '10m']) as Steps) : [],
      relearningSteps: settings.enableShortTerm ? ((settings.relearningSteps || ['10m']) as Steps) : [],
      allowModelOverride: false,
    });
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
    raw: number,
    minimum: number,
    maximum: number,
    now: number,
    reps: number,
  ): number {
    return this.loadBalancer.reviewIntervalDays(node, reviewDeckId, raw, minimum, maximum, now, reps);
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

  saveDeckConfig(
    input: { folderId: string; overrides: unknown },
    onAfterUpdate?: (rescheduleDeckId: string | null) => void,
  ) {
    return this.serializeUpdate(async () => {
      this.profiles.configuration(input.folderId);
      const overrides = normalizeReviewOverrides(input.overrides);
      const profiles = new DeckProfiles(this.repository, this.settings, { folderId: input.folderId, overrides });
      await this.prepareProfiles(profiles);
      if (overrides) {
        saveDeckSettingsOverrides(this.repository, input.folderId, JSON.stringify(overrides), this.now());
      } else {
        deleteDeckSettingsOverrides(this.repository, input.folderId);
      }
      const reschedule = this.settings.rescheduleOnChange && this.schedulerSettingsChanged(profiles);
      this.profiles = profiles;
      this.loadBalancer.invalidate();
      onAfterUpdate?.(reschedule && isReviewDeckId(input.folderId) ? input.folderId : null);
      return profiles.configuration(input.folderId);
    });
  }

  saveConfig(input: { settings: unknown; shortcuts: unknown }, onAfterUpdate?: (rescheduleAll: boolean) => void) {
    return this.serializeUpdate(async () => {
      const previous = this.settings;
      const settings = normalizeSettings(input.settings);
      const shortcuts = normalizeShortcuts(input.shortcuts);
      const profiles = new DeckProfiles(this.repository, settings);
      await this.prepareProfiles(profiles);
      const now = this.now();
      this.repository.transaction(() => {
        this.repository.setSetting('studySettings', settings);
        this.repository.setSetting('shortcuts', { ...shortcuts, creationShortcutVersion: 1 });
        this.repository.setSetting('fontSize', settings.fontSize);
        this.repository.setSetting('theme', settings.theme);
        this.repository.recordSyncedSettingChanges(previous, settings, now);
      });
      const reschedule = settings.rescheduleOnChange && this.schedulerSettingsChanged(profiles);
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
