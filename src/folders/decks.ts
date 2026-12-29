/** 解析牌组配置继承，提供有效参数及配置标识。 */
import { t } from '../core/i18n';
import { normalizeReviewOverrides, reviewSettings, type ReviewSettings, type StudySettings } from '../core/settings';
import type { DeckConfiguration, FolderInfo } from '../core/model';

type DeckProfileReader = {
  readonly reviewDecks: () => readonly Readonly<FolderInfo>[];
  readonly folders: () => readonly Readonly<FolderInfo>[];
  readonly ascendingTodoPriority: boolean;
  readonly directory: {
    readonly listDeckOverrides: () => readonly Readonly<{ folderId: string; rawOverrides: string }>[];
  };
};

type DeckProposal = { folderId: string; overrides: Partial<ReviewSettings> | null };

export class DeckProfiles {
  readonly folders: Map<string, FolderInfo>;
  private baseGlobal: ReviewSettings;
  private readonly legacy: boolean;
  private readonly configurable: Set<string>;
  private overrides = new Map<string, Partial<ReviewSettings>>();
  private effective = new Map<string, ReviewSettings>();
  private childrenByParent?: Map<string, string[]>;
  get global(): ReviewSettings {
    return this.baseGlobal;
  }
  constructor(
    repository: DeckProfileReader,
    settings: StudySettings,
    proposed?: DeckProposal | readonly DeckProposal[],
  ) {
    this.baseGlobal = reviewSettings(settings);
    const decks = repository.reviewDecks();
    this.folders = new Map([...repository.folders(), ...decks].map(folder => [folder.id, folder]));
    this.legacy = !repository.ascendingTodoPriority;
    this.configurable = new Set(this.legacy ? this.folders.keys() : decks.map(deck => deck.id));
    for (const row of repository.directory.listDeckOverrides()) {
      if (!this.configurable.has(row.folderId)) continue;
      const fields = normalizeReviewOverrides(JSON.parse(row.rawOverrides), this.legacy);
      if (fields && Object.keys(fields).length) this.overrides.set(row.folderId, fields);
    }
    // 先叠加各组最终覆盖，再统一解析继承。跳过组沿用原覆盖，显式 null 恢复继承。
    if (proposed) {
      const single = 'folderId' in proposed;
      const changes = single ? [proposed] : proposed;
      const seen = new Set<string>();
      for (const { folderId, overrides } of changes) {
        if (!this.configurable.has(folderId)) throw Error(t('牌组不存在或已删除。'));
        if (seen.has(folderId)) throw Error(t('牌组复习设置无效。'));
        seen.add(folderId);
        if (overrides === null) this.overrides.delete(folderId);
        else this.overrides.set(folderId, structuredClone(normalizeReviewOverrides(overrides, this.legacy) || {}));
      }
    }
    for (const id of this.folders.keys()) this.resolve(id);
  }
  /** 按序增量叠加单个组的参数覆盖，仅失效受影响子树，避免批量恢复平方级重建。 */
  stageOverrides(folderId: string | null, overrides: Partial<ReviewSettings>): void {
    if (!folderId) {
      this.baseGlobal = reviewSettings({ ...this.baseGlobal, ...overrides } as StudySettings);
      this.effective.clear();
      return;
    }
    if (!this.configurable.has(folderId)) throw Error(t('牌组不存在或已删除。'));
    const merged = normalizeReviewOverrides({ ...this.overrides.get(folderId), ...overrides }, this.legacy) || {};
    this.overrides.set(folderId, structuredClone(merged));
    if (!this.childrenByParent) {
      this.childrenByParent = new Map();
      for (const folder of this.folders.values()) {
        if (!folder.parentId || folder.id.startsWith('review-deck:import-')) continue;
        let list = this.childrenByParent.get(folder.parentId);
        if (!list) this.childrenByParent.set(folder.parentId, (list = []));
        list.push(folder.id);
      }
    }
    const queue = [folderId];
    for (let i = 0; i < queue.length; i++) {
      const current = queue[i];
      this.effective.delete(current);
      const children = this.childrenByParent.get(current);
      if (children) for (const child of children) queue.push(child);
    }
  }
  private baseline(parent: ReviewSettings): ReviewSettings {
    // 复习排程向上就近继承：未覆盖的字段始终沿用最近父级生效值，局部覆盖只改本字段。
    return { ...parent };
  }
  resolve(id: string | null): ReviewSettings {
    if (!id) return this.global;
    if (this.effective.has(id)) return this.effective.get(id)!;
    const chain: string[] = [],
      seen = new Set<string>();
    let cursor: string | null = id;
    while (cursor && this.folders.has(cursor) && !this.effective.has(cursor)) {
      if (seen.has(cursor)) throw Error(t('牌组目录包含循环。'));
      seen.add(cursor);
      chain.push(cursor);
      cursor = cursor.startsWith('review-deck:import-') ? null : this.folders.get(cursor)!.parentId;
    }
    let base = cursor ? this.effective.get(cursor) || this.global : this.global;
    for (const current of chain.reverse()) {
      if (!this.configurable.has(current)) {
        base = this.global;
        this.effective.set(current, base);
        continue;
      }
      const overrides = this.overrides.get(current);
      const baseline = this.baseline(base);
      const changesModel = overrides?.fsrsVersion !== undefined && overrides.fsrsVersion !== baseline.fsrsVersion;
      base = { ...baseline, fsrsWeights: changesModel ? [] : baseline.fsrsWeights, ...overrides };
      this.effective.set(current, base);
    }
    return this.effective.get(id) || this.global;
  }
  all() {
    return [this.global, ...Array.from(this.configurable, id => this.resolve(id))];
  }
  hasReadingLimitOverride(id: string | null): boolean {
    const seen = new Set<string>();
    for (
      let cursor = id;
      cursor && this.configurable.has(cursor) && !seen.has(cursor);
      cursor = this.folders.get(cursor)!.parentId
    ) {
      seen.add(cursor);
      const overrides = this.overrides.get(cursor);
      if (overrides && Object.hasOwn(overrides, 'readingPerDay')) return true;
    }
    return false;
  }
  path(id: string): string {
    let cursor = this.folders.get(id);
    if (!cursor) throw Error(t('牌组不存在或已删除。'));
    const path: string[] = [];
    while (cursor) {
      path.unshift(cursor.title);
      cursor = cursor.parentId ? this.folders.get(cursor.parentId) : undefined;
    }
    return path.join(' / ');
  }
  configuration(id: string): DeckConfiguration {
    const folder = this.folders.get(id);
    if (!folder || !this.configurable.has(id)) throw Error(t('牌组不存在或已删除。'));
    let from = t('全局默认');
    let cursor = folder.parentId ? this.folders.get(folder.parentId) : undefined;
    while (cursor) {
      if (this.overrides.has(cursor.id)) {
        from = cursor.title;
        break;
      }
      cursor = cursor.parentId ? this.folders.get(cursor.parentId) : undefined;
    }
    return {
      folderId: id,
      title: folder.title,
      path: this.path(id),
      inheritedFrom: from,
      overrides: this.overrides.get(id) || null,
      inherited: this.baseline(this.resolve(folder.parentId)),
      effective: this.resolve(id),
    };
  }
}
export function profileKey(value: ReviewSettings) {
  return JSON.stringify([
    value.desiredRetention,
    value.maximumInterval,
    value.enableShortTerm,
    value.fsrsVersion || 'FSRS-6',
    value.fsrsWeights,
    value.learningSteps,
    value.relearningSteps,
  ]);
}
