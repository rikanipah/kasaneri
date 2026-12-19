/** 装配设置窗口与页签，管理配置草稿及保存。 */
import { collectSettings, collectLimits, lockBatchSettings } from './collect-settings';
import { contextMenuPreferences } from './context-menu-settings';
import { renderSync, SyncPanelState } from '../../features/sync';
import { createHint, createSection } from './preference-kit';
import { t } from '../../core/i18n';
import { renderFileSnapshots, backupKeywords } from './file-snapshots';
import { renderBackup } from '../../features/backup';
import { openAttachmentManager, renderTrash } from '../../features/trash';
import {
  renderReviewSettings,
  type ReviewOptimizeState,
  type ReviewSettingsHelpers,
} from '../../features/review-settings';
import {
  DAILY_LIMIT_KEYS,
  REVIEW_KEYS,
  type Shortcuts,
  type StudySettings,
  type ReviewSettings,
} from '../../core/settings';
import { isReviewDeckId, type TreeNode, type DeckConfiguration, type SettingsConflict } from '../../core/model';
import { renderFilesTab, renderGeneralTab, renderShortcutsTab } from './preferences-general-tabs';
import {
  createDailyLimitField,
  createPreferenceField,
  renderAppearanceTab,
  renderGlobalReadingTab,
  renderReviewTab,
  type PreferencesTabHost,
} from './preferences-review-tab';
export interface Configuration {
  ascendingTodoPriority?: boolean;
  settings: StudySettings;
  shortcuts: Shortcuts;
  algorithm: string;
}
export type PreferenceTab =
  | 'appearance'
  | 'general'
  | 'review'
  | 'reading'
  | 'files'
  | 'sync'
  | 'backup'
  | 'trash'
  | 'shortcuts'
  | 'contextMenu';
export class PreferencesDialog {
  private dialog = document.createElement('dialog');
  private content = document.createElement('div');
  private draft!: Configuration;
  private saved!: Configuration;
  private savedDeck: DeckConfiguration | null = null;
  private tab: PreferenceTab = 'general';
  private node: TreeNode | null = null;
  private priority: string = '';
  private deck: DeckConfiguration | null = null;
  private inherit = true;

  private optimize: ReviewOptimizeState = { result: null, note: '', pendingWeights: null, busy: false };

  readonly syncPanel = new SyncPanelState();
  private viewVersion = 0;

  private position = { x: 0, y: 0 };
  constructor(
    private apply: (
      draft: Configuration,
      node: TreeNode | null,
      priority: number | null,
    ) => Promise<Configuration | null>,
    private applyDeck: (id: string, overrides: Partial<ReviewSettings> | null) => Promise<DeckConfiguration | null>,
    private openConflicts: (nodeId?: string) => void,
    private beforeSnapshotExport: () => Promise<void>,
    private previewOptimization: NonNullable<ReviewSettingsHelpers['batchHost']>['preview'],
    private refreshOptimization: () => Promise<Configuration>,
  ) {
    this.dialog.id = 'preferences';
    this.dialog.oncancel = event => {
      if (this.content.inert) event.preventDefault();
    };
    this.content.className = 'preference-content';
    this.dialog.append(this.content);
    document.body.append(this.dialog);

    try {
      const saved = JSON.parse(localStorage.getItem('preferencesSize') || 'null') as {
        width: number;
        height: number;
      } | null;
      if (saved && saved.width > 360 && saved.height > 320) {
        this.dialog.style.width = saved.width + 'px';
        this.dialog.style.height = saved.height + 'px';
      }
    } catch {}
    window.addEventListener('resize', () => {
      if (this.dialog.open) this.moveDialog(this.position);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    new ResizeObserver(() => {
      if (!this.dialog.open) return;
      const width = Math.round(this.dialog.getBoundingClientRect().width),
        height = Math.round(this.dialog.getBoundingClientRect().height);
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          localStorage.setItem('preferencesSize', JSON.stringify({ width, height }));
        } catch {}
      }, 500);
    }).observe(this.dialog);
  }
  private moveDialog(position: { x: number; y: number }) {
    const { width, height } = this.dialog.getBoundingClientRect();
    this.position = {
      x: Math.max(0, Math.min(Math.round(position.x), innerWidth - width)),
      y: Math.max(0, Math.min(Math.round(position.y), innerHeight - height)),
    };
    this.dialog.style.left = this.position.x + 'px';
    this.dialog.style.top = this.position.y + 'px';
  }
  private placeDialog() {
    const rect = this.dialog.getBoundingClientRect();
    let position = { x: (innerWidth - rect.width) / 2, y: (innerHeight - rect.height) / 2 };
    try {
      const saved = JSON.parse(localStorage.getItem('preferencesPosition') || 'null');
      if (Number.isFinite(saved?.x) && Number.isFinite(saved?.y)) position = saved;
    } catch {}
    this.moveDialog(position);
  }
  open(tab: PreferenceTab, configuration: Configuration, node: TreeNode | null) {
    const version = ++this.viewVersion;
    if (this.dialog.open) {
      this.dialog.close();
    }
    this.saved = structuredClone(configuration);
    this.draft = structuredClone(configuration);
    this.tab = tab === 'trash' ? 'backup' : tab;
    this.node = node;
    this.priority = node?.priority?.toString() ?? '';
    this.savedDeck = null;
    this.deck = null;
    this.optimize = { result: null, note: '', pendingWeights: null, busy: false };
    const show = () => {
      if (version !== this.viewVersion) return;
      this.render();
      this.dialog.showModal();
      this.placeDialog();
    };
    if (tab === 'sync') void this.loadSync(version).then(show);
    else show();
  }
  openDeck(deck: DeckConfiguration, configuration: Configuration, node: TreeNode) {
    if (!isReviewDeckId(deck.folderId)) return;
    this.viewVersion++;
    if (this.dialog.open) this.dialog.close();
    this.saved = structuredClone(configuration);
    this.draft = structuredClone(configuration);
    this.savedDeck = structuredClone(deck);
    this.deck = structuredClone(deck);
    this.tab = 'review';
    this.inherit = false;
    this.node = node;
    this.priority = node.priority?.toString() ?? '';
    this.optimize = { result: null, note: '', pendingWeights: null, busy: false };
    this.render();
    this.dialog.showModal();
    this.placeDialog();
  }
  private render() {
    const error = document.createElement('p');
    error.className = 'preference-error';
    error.hidden = true;
    error.setAttribute('role', 'alert');
    let commit = async () => {};

    const SHELL: Array<[string, string, PreferenceTab[]]> = this.deck
      ? [[t('设置'), '', ['general', 'review']]]
      : [
          [t('选项'), '', ['appearance', 'general', 'review', 'reading', 'files', 'sync', 'backup']],
          [t('其它'), '', ['shortcuts', 'contextMenu']],
        ];
    const LABELS: { [key in PreferenceTab]: string } = {
      appearance: t('外观'),
      general: t('常规'),
      review: t(this.deck ? '复习设置' : '默认复习'),
      reading: t(this.deck ? '待办设置' : '默认待办'),
      files: t('文件管理'),
      sync: t('同步'),
      backup: t('快照与回收站'),
      trash: t('垃圾桶'),
      shortcuts: t('快捷键'),
      contextMenu: t('右键菜单'),
    };
    const title = document.createElement('h3');
    title.textContent = this.deck ? t('设置') + ' · ' + this.deck.title : t('设置');
    const nav = document.createElement('nav');
    nav.className = 'preference-nav';
    const search = document.createElement('input');
    search.type = 'search';
    search.placeholder = t('搜索设置…');
    search.className = 'preference-search';
    search.setAttribute('aria-label', t('搜索设置'));
    const navList = document.createElement('div');
    for (const [groupName, , keys] of SHELL) {
      const group = document.createElement('div');
      group.className = 'preference-nav-group';
      group.append(
        Object.assign(document.createElement('p'), { className: 'preference-nav-heading', textContent: groupName }),
      );
      for (const key of keys) {
        const button = document.createElement('button');
        button.dataset.tab = key;
        button.className = 'preference-nav-item';
        button.textContent = LABELS[key];
        button.dataset.search = (LABELS[key] + (key === 'backup' ? backupKeywords() : '')).toLowerCase();
        button.classList.toggle('is-active', key === this.tab);
        button.onclick = () => {
          const version = ++this.viewVersion;
          if (key === this.tab && (key !== 'sync' || this.syncPanel.status)) return;
          const show = () => {
            if (version !== this.viewVersion || !this.dialog.open) return;
            this.collect();
            this.tab = key;
            this.render();
          };
          if (key === 'sync') void this.loadSync(version).then(show);
          else show();
        };
        group.append(button);
      }
      navList.append(group);
    }

    search.oninput = () => {
      const keyword = search.value.trim().toLowerCase();
      for (const item of navList.querySelectorAll<HTMLButtonElement>('.preference-nav-item'))
        item.hidden = !item.dataset.search?.includes(keyword);
    };
    nav.append(search, navList);
    const body = document.createElement('div');
    body.className = 'preference-body';

    const close = document.createElement('button');
    close.className = 'preference-close';
    close.type = 'button';
    close.textContent = '×';
    close.setAttribute('aria-label', t('关闭设置'));
    close.title = t('关闭（Esc）');
    close.onclick = () => this.dialog.close();
    const main = document.createElement('div');
    main.className = 'preference-main';

    const header = document.createElement('div');
    header.className = 'preference-header';
    header.append(title);
    if (this.tab === 'review') {
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'save-review-settings';
      save.textContent = t('保存设置');
      save.onclick = () => void commit();
      header.append(save);
    }
    main.append(header, close, body);

    header.style.cursor = 'move';
    header.addEventListener('pointerdown', event => {
      if ((event.target as HTMLElement).closest('button')) return;
      event.preventDefault();
      const rect = this.dialog.getBoundingClientRect();
      const start = { x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
      const move = (moveEvent: PointerEvent) => {
        this.moveDialog({ x: start.left + moveEvent.clientX - start.x, y: start.top + moveEvent.clientY - start.y });
      };
      const stop = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', stop);
        window.removeEventListener('pointercancel', stop);
        try {
          localStorage.setItem('preferencesPosition', JSON.stringify(this.position));
        } catch {}
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', stop);
      window.addEventListener('pointercancel', stop);
    });
    let currentCard: HTMLElement | null = null;
    if (!this.deck && this.tab === 'shortcuts') {
      renderShortcutsTab(body, this.draft.shortcuts, () => commit());
    } else {
      const owner = this;
      const host: PreferencesTabHost = {
        deck: this.deck,
        get inherit() {
          return owner.inherit;
        },
        set inherit(v) {
          owner.inherit = v;
        },
        draftSettings: this.draft.settings,
        node: this.node,
        priority: this.priority,
        ascendingTodoPriority: this.draft.ascendingTodoPriority,
        container: () => currentCard || body,
        rerender: () => this.render(),
        collect: () => this.collect(),
        commit: () => commit(),
      };
      const section = createSection(
        () => body,
        card => {
          currentCard = card;
        },
      );
      const field = createPreferenceField(host);
      const limitField = createDailyLimitField(host);
      const hint = createHint(() => currentCard || body);
      if (this.deck && this.tab === 'review') {
        hint(t('牌组：{0}。自定义复习参数后，未单独设定的参数使用全局默认值。', this.deck.path));
      }
      if (this.deck && this.tab === 'general') {
        section(t('常规'));
        hint(t('牌组路径 · {0}', this.deck.path));
      } else if ((this.deck && !this.inherit) || (!this.deck && this.tab === 'review')) {
        const optimization = this.optimize;
        const current = () => this.dialog.open && this.optimize === optimization && body.isConnected;
        renderReviewTab(host, section, hint, field, limitField, input =>
          renderReviewSettings(optimization, {
            ...input,
            rerender: () => {
              if (!this.dialog.open || this.optimize !== optimization || this.tab !== 'review') return;
              const top = this.content.querySelector('.preference-body')?.scrollTop || 0;
              this.render();
              const next = this.content.querySelector('.preference-body');
              if (next) next.scrollTop = top;
            },
            batchHost: {
              current,
              preview: this.previewOptimization,
              lock: () => lockBatchSettings(this.content, this.saved.settings),
              refresh: async () => {
                const saved = await this.refreshOptimization();
                if (!current()) return;
                this.saved = structuredClone(saved);
                this.draft = structuredClone(saved);
                Object.assign(optimization, { result: null, note: '', pendingWeights: null });
              },
            },
          }),
        );
      } else if (this.tab === 'appearance') {
        renderAppearanceTab(host, section, hint, field);
      } else if (this.tab === 'general') {
        renderGeneralTab({
          section,
          hint,
          field,
          openAttachmentManager,
        });
      } else if (this.tab === 'reading') {
        renderGlobalReadingTab(host, section, hint, field, limitField);
      } else if (this.tab === 'sync') {
        renderSync(body, this.syncPanel, {
          hint,
          section,
          rerender: () => {
            if (this.tab === 'sync' && this.dialog.open) this.render();
          },
          openConflicts: nodeId => {
            this.dialog.close();
            this.openConflicts(nodeId);
          },
          reloadDraft: async isActive => {
            const configuration = await window.reading.request<Configuration>('configGet');
            if (isActive()) this.draft = structuredClone(configuration);
          },
        });
      } else if (this.tab === 'files') {
        renderFilesTab(() => currentCard || body, hint);
      } else if (this.tab === 'backup') {
        section(t('回收站'));
        renderTrash({
          hint,
          section,
          field,
          retentionDays: () => this.draft.settings.trashRetentionDays,
          closePreferences: () => this.dialog.close(),
        });
        renderFileSnapshots(section(t('单文件快照')), this.beforeSnapshotExport);
        renderBackup(body, { hint, section, beforeSnapshotExport: this.beforeSnapshotExport });
      } else if (this.tab === 'contextMenu') {
        body.append(contextMenuPreferences());
      }
    }

    const discard = () => {
      this.draft = structuredClone(this.saved);
      this.deck = structuredClone(this.savedDeck);
      this.optimize.pendingWeights = null;
      this.optimize.note = '';
      this.render();
    };
    commit = async () => {
      if (this.content.inert) return;
      this.content.inert = true;
      try {
        this.collect();
        const limits = collectLimits(this.content);
        if (this.deck) {
          const previous = this.deck,
            reviewTab = this.tab === 'review';
          if (!reviewTab) return;
          const overrides: Partial<ReviewSettings> = { ...previous.overrides };
          for (const key of REVIEW_KEYS) {
            if (DAILY_LIMIT_KEYS.some(limit => limit === key)) continue;
            if (
              Object.hasOwn(overrides, key) ||
              JSON.stringify(previous.effective[key]) !== JSON.stringify(previous.inherited[key])
            )
              Object.assign(overrides, { [key]: previous.effective[key] });
          }
          for (const key of DAILY_LIMIT_KEYS) {
            const value = limits[key];
            if (value === undefined) delete overrides[key];
            else overrides[key] = value;
          }
          if (JSON.stringify(overrides) !== JSON.stringify(previous.overrides ?? {})) {
            const result = await this.applyDeck(previous.folderId, Object.keys(overrides).length ? overrides : null);
            if (this.deck === previous) {
              if (!result) return discard();
              this.savedDeck = structuredClone(result);
              this.deck = result;
              if (
                reviewTab &&
                REVIEW_KEYS.some(
                  key =>
                    !DAILY_LIMIT_KEYS.some(limit => limit === key) &&
                    JSON.stringify(result.effective[key]) !== JSON.stringify(previous.effective[key]),
                )
              )
                this.render();
            }
          }
        } else {
          Object.assign(this.draft.settings, limits);
          const result = await this.apply(
            this.draft,
            this.tab === 'reading' && this.node?.kind !== 'folder' ? this.node : null,
            this.priority === '' ? null : Number(this.priority),
          );
          if (!result) return discard();
          this.saved = structuredClone(result);
          this.draft = structuredClone(result);
        }
        error.hidden = true;
      } catch (reason) {
        error.textContent = reason instanceof Error ? reason.message : String(reason);
        error.hidden = false;
        error.scrollIntoView({ block: 'nearest' });
      } finally {
        this.content.inert = false;
      }
    };
    body.append(error);
    this.content.replaceChildren(nav, main);
  }
  private async loadSync(version: number) {
    try {
      const [state, conflicts] = await Promise.all([
        window.reading.syncStatus(),
        window.reading.syncSettingsConflicts().catch(() => [] as SettingsConflict[]),
      ]);
      if (version !== this.viewVersion) return;
      this.syncPanel.status = state;
      this.syncPanel.conflicts = conflicts;
      this.syncPanel.draft = {
        enabled: state.config.enabled,
        startEnabled: state.config.startEnabled,
        port: state.config.port,
        peers: (state.config.peers || []).map((peer: string | { name?: string; address: string }) =>
          typeof peer === 'string'
            ? { name: peer, address: peer }
            : { name: peer.name || peer.address, address: peer.address },
        ),
      };
      this.syncPanel.hasPassphrase = Boolean(state.hasPassphrase);
      this.syncPanel.name = state.deviceName || '';
    } catch {
      if (version === this.viewVersion) this.syncPanel.status = null;
    }
  }
  private collect() {
    collectSettings(this.content, this.draft.settings, this.deck, this.inherit);
    const select = this.content.querySelector<HTMLSelectElement>('#node-priority');
    if (select) this.priority = select.value;
  }
}
