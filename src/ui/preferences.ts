/** 装配设置窗口与页签，管理配置草稿及保存。 */
import { contextMenuPreferences } from './context-menu-settings';
import { renderSync, SyncPanelState } from '../features/sync';
import { createHint, createSection, preferenceHint } from './preference-kit';
import { getLocale, parseLocale, t } from '../core/i18n';
import { renderHelp } from '../features/help';
import { renderBackup } from '../features/backup';
import { openAttachmentManager, renderTrash } from '../features/trash';
import { renderReviewSettings, type ReviewOptimizeState } from '../features/review-settings';
import {
  COMMANDS,
  DAILY_LIMIT_KEYS,
  REVIEW_KEYS,
  shortcutFromEvent,
  type DailyLimit,
  type DailyLimitKey,
  type Shortcuts,
  type StudySettings,
  type ReviewSettings,
} from '../core/settings';
import { isReviewDeckId, type TreeNode, type DeckConfiguration } from '../core/model';
import type { SettingsConflict } from '../settings/sync';
import { icon, type IconName } from './icons';

export interface Configuration {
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
  | 'contextMenu'
  | 'help';
export class PreferencesDialog {
  private dialog = document.createElement('dialog');
  private content = document.createElement('div');
  private draft!: Configuration;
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
    private apply: (draft: Configuration, node: TreeNode | null, priority: number | null) => Promise<Configuration>,
    private applyDeck: (id: string, overrides: Partial<ReviewSettings> | null) => Promise<DeckConfiguration>,
    private openConflicts: (nodeId?: string) => void,
    private applyPriority: (node: TreeNode, priority: number | null) => Promise<void>,
  ) {
    this.dialog.id = 'preferences';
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
    this.draft = structuredClone(configuration);
    this.tab = tab;
    this.node = node;
    this.priority = node?.priority?.toString() ?? '';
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
    this.viewVersion++;
    if (this.dialog.open) this.dialog.close();
    this.draft = structuredClone(configuration);
    this.deck = structuredClone(deck);
    this.tab = isReviewDeckId(deck.folderId) ? 'review' : 'reading';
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

    const reviewDeck = Boolean(this.deck && isReviewDeckId(this.deck.folderId));
    const SHELL: Array<[string, string, PreferenceTab[]]> = this.deck
      ? [[t('设置'), '', reviewDeck ? ['general', 'review'] : ['general', 'reading']]]
      : [
          [t('选项'), '', ['appearance', 'general', 'review', 'reading', 'files', 'sync', 'backup', 'trash']],
          [t('其它'), '', ['shortcuts', 'contextMenu', 'help']],
        ];
    const LABELS: { [key in PreferenceTab]: string } = {
      appearance: t('外观'),
      general: t('常规'),
      review: t(this.deck ? '复习设置' : '默认复习'),
      reading: t(this.deck ? '待办设置' : '默认待办'),
      files: t('文件管理'),
      sync: t('同步'),
      backup: t('备份与导入'),
      trash: t('垃圾桶'),
      shortcuts: t('快捷键'),
      contextMenu: t('右键菜单'),
      help: t('帮助与说明'),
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
        item.hidden = !!keyword && !item.textContent!.toLowerCase().includes(keyword);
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
      body.append(preferenceHint(t('点击输入框后按下组合键。复习评价键只在对应卡片中生效，文字编辑时保留正常输入。')));
      for (const command of COMMANDS) {
        const row = document.createElement('label');
        row.className = 'shortcut-row';
        const name = document.createElement('span');
        name.textContent = t(command.name);
        const input = document.createElement('input');
        input.readOnly = true;
        input.value = this.draft.shortcuts[command.id];
        input.placeholder = t('未绑定');
        input.setAttribute('aria-label', t('{0}快捷键', t(command.name)));
        input.dataset.command = command.id;
        input.onkeydown = event => {
          if (event.key === 'Tab') return;
          event.preventDefault();
          event.stopPropagation();
          if (event.key === 'Escape') {
            input.blur();
            return;
          }
          if (
            (event.key === 'Backspace' || event.key === 'Delete') &&
            !event.ctrlKey &&
            !event.altKey &&
            !event.metaKey
          ) {
            input.value = '';
            this.draft.shortcuts[command.id] = '';
            return;
          }
          const value = shortcutFromEvent(event);
          if (value) {
            input.value = value;
            this.draft.shortcuts[command.id] = value;
          }
        };
        input.onblur = () => void commit();
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.textContent = t('清除');
        clear.onclick = event => {
          event.preventDefault();
          input.value = '';
          this.draft.shortcuts[command.id] = '';
          void commit();
        };
        row.append(name, input, clear);
        body.append(row);
      }
    } else {
      const section = createSection(
        () => body,
        card => {
          currentCard = card;
        },
      );
      const field = (
        label: string,
        key: keyof StudySettings,
        type: 'number' | 'select' | 'checkbox' | 'text',
        options?: Array<[string, string]>,
        limits?: [number, number, number],
      ) => {
        if (this.deck && this.inherit) return;
        const row = document.createElement('label');
        row.className = 'setting-row';
        const text = document.createElement('span');
        text.textContent = label;
        const input = type === 'select' ? document.createElement('select') : document.createElement('input');
        input.dataset.setting = key;
        input.setAttribute('aria-label', label);
        const value = this.deck
          ? (this.inherit ? this.deck.inherited : this.deck.effective)[key as keyof ReviewSettings]
          : this.draft.settings[key];
        if (input instanceof HTMLSelectElement) {
          for (const [value, name] of options || []) {
            const item = document.createElement('option');
            item.value = value;
            item.textContent = name;
            input.append(item);
          }
          input.value = String(value);
        } else {
          input.type = type === 'text' ? 'text' : type;
          input.value = String(value ?? '');
          if (type === 'checkbox') input.checked = !!value;
          if (limits) {
            input.min = String(limits[0]);
            input.max = String(limits[1]);
            input.step = String(limits[2]);
          }
        }
        input.disabled = !!this.deck && this.inherit;

        input.addEventListener('change', () => {
          void commit();
          if (key === 'enableShortTerm') this.render();
        });
        row.append(text, input);
        (currentCard || body).append(row);
      };
      const limitField = (label: string, key: DailyLimitKey) => {
        const row = document.createElement('div');
        row.className = 'setting-row';
        const text = document.createElement('span');
        text.textContent = label;
        const control = document.createElement('span');
        control.className = 'daily-limit-control';
        const mode = document.createElement('select');
        mode.dataset.dailyLimit = key;
        mode.setAttribute('aria-label', label);
        if (this.deck) {
          const inherited = this.deck.inherited[key];
          mode.add(new Option(t('继承（{0}）', inherited === null ? t('不限') : inherited), 'inherit'));
        }
        mode.add(new Option(t('不限'), 'unlimited'));
        mode.add(new Option(t('指定张数'), 'count'));
        const value = this.deck ? this.deck.overrides?.[key] : this.draft.settings[key];
        mode.value = value === undefined ? 'inherit' : value === null ? 'unlimited' : 'count';
        const count = document.createElement('input');
        count.dataset.dailyLimitCount = '';
        count.type = 'number';
        count.min = '0';
        count.max = '10000';
        count.step = '1';
        count.required = true;
        count.value = String(value ?? 0);
        count.hidden = mode.value !== 'count';
        count.setAttribute('aria-label', t('{0} · 张数', label));
        mode.onchange = () => {
          count.hidden = mode.value !== 'count';
          if (!count.hidden) count.focus();
          void commit();
        };
        count.onchange = () => void commit();
        control.append(mode, count);
        row.append(text, control);
        (currentCard || body).append(row);
      };
      const hint = createHint(() => currentCard || body);
      if (this.deck && this.tab === 'review') {
        hint(t('牌组：{0}。自定义复习参数后，未单独设定的参数使用全局默认值。', this.deck.path));
      }

      if (this.deck && this.tab === 'general') {
        section(t('常规'));
        hint(t(reviewDeck ? '牌组路径 · {0}' : '文件夹路径 · {0}', this.deck.path));
      } else if (this.deck && this.tab === 'reading') {
        const group = section(t('待办设置'));
        limitField(t('每天最多待办'), 'readingPerDay');
        hint(t('0 张不出卡。子牌组仍受各级父牌组的剩余额度限制。'));
        const row = document.createElement('label');
        row.className = 'setting-row';
        const label = document.createElement('span');
        label.textContent = t('待办优先级');
        const select = document.createElement('select');
        select.id = 'node-priority';
        select.add(new Option(t('继承父级／默认'), ''));
        select.add(new Option(t('0 · 优先处理'), '0'));
        for (let priority = 1; priority <= 9; priority++) select.add(new Option(String(priority), String(priority)));
        select.value = this.priority;
        select.onchange = () => void commit();
        row.append(label, select);
        group.append(row);
        hint(t('文件夹的待办优先级供下级项目继承。'));
      } else if ((this.deck && !this.inherit) || (!this.deck && this.tab === 'review')) {
        const profile = this.deck ? (this.inherit ? this.deck.inherited : this.deck.effective) : this.draft.settings;
        renderReviewSettings(this.optimize, {
          deck: this.deck,
          inherit: this.inherit,
          profile,
          container: () => currentCard || body,
          section,
          hint,
          field,
          limitField,
          collect: () => this.collect(),
          rerender: () => this.render(),
          breakInherit: () => {
            if (this.deck) {
              this.inherit = false;
              this.deck.effective = { ...this.deck.inherited };
            }
          },
        });
      } else if (this.tab === 'appearance') {
        section(t('主题'));

        hint(t('界面固定深色主题（浅色主题已归档）。'));
        section(t('文字'));
        field(t('正文字号'), 'fontSize', 'number', undefined, [10, 48, 1]);
        hint(t('工作区正文与卡片内容的字号（10–48px）。Ctrl+滚轮也能临时缩放。'));
        const custom = section(t('自定义样式'));
        const cssArea = document.createElement('textarea');
        cssArea.className = 'preference-css';
        cssArea.spellcheck = false;
        cssArea.placeholder = ':root { --accent:#e07a5f; --background-primary:#fffdf8; }';
        cssArea.value = this.draft.settings.customCss || '';
        cssArea.oninput = () => {
          this.draft.settings.customCss = cssArea.value;
        };
        cssArea.onchange = () => void commit();
        custom.append(cssArea);
        hint(
          t(
            '写标准 CSS（变量、选择器都行），保存后立即生效，留空表示不用。常用变量：--accent / --background-primary / --border / --text-normal。',
          ),
        );
      } else if (this.tab === 'general') {
        const languageSection = section(t('语言'));
        const languageRow = document.createElement('label');
        languageRow.className = 'setting-row';
        const languageLabel = document.createElement('span');
        languageLabel.textContent = t('界面语言');
        const languageSelect = document.createElement('select');
        languageSelect.id = 'interface-language';
        languageSelect.add(new Option(t('简体中文'), 'zh-CN'));
        languageSelect.add(new Option('English', 'en'));
        languageSelect.value = getLocale();
        const languageNote = preferenceHint('');
        languageNote.setAttribute('role', 'status');
        const updateLanguageNote = () => {
          languageNote.textContent =
            languageSelect.value === getLocale() ? '' : t('已保存。重新打开 Kasaneri 后应用新语言。');
        };
        languageSelect.disabled = true;
        void window.reading
          .getLanguage()
          .then(value => {
            languageSelect.value = value;
            updateLanguageNote();
          })
          .catch(reason => {
            languageNote.textContent = String(reason);
          })
          .finally(() => {
            languageSelect.disabled = false;
          });
        languageSelect.onchange = async () => {
          const locale = parseLocale(languageSelect.value);
          if (!locale) return;
          languageSelect.disabled = true;
          try {
            await window.reading.setLanguage(locale);
            updateLanguageNote();
          } catch (reason) {
            languageSelect.value = await window.reading.getLanguage().catch(() => getLocale());
            languageNote.textContent = String(reason);
          } finally {
            languageSelect.disabled = false;
          }
        };
        languageRow.append(languageLabel, languageSelect);
        languageSection.append(languageRow, languageNote);
        hint(t('语言偏好保存在本机，适用于所有窗口。'));

        section(t('目录'));
        field(t('默认文件夹名称'), 'defaultFolderName', 'text');
        hint(
          t('资料库没有任何文件夹时自动创建这个文件夹；旧库的「未归类」会改成这里的名字。也可以直接在待办树里 F2 改。'),
        );

        section(t('媒体'));
        field(t('音频自动播放'), 'audioAutoplay', 'checkbox');
        hint(t('打开后，正文/卡片里的音频与视频会一出现就自动播放；关闭时需手动点播放。'));

        section(t('删除'));
        field(t('删除前弹确认框'), 'confirmDelete', 'checkbox');
        field(t('删除牌组或体系文件夹前弹确认框'), 'confirmZoneDelete', 'checkbox');
        hint(
          t(
            '默认关闭：点「删除卡片 / 删除文件夹」直接进垃圾桶。打开后每次删除都先问一次。两种方式都能用 Ctrl+Z 撤销，或到垃圾桶恢复。',
          ),
        );
        const functions = section(t('功能栏'));
        const descriptions: Array<[IconName, string]> = [
          ['panel-right-close', t('待办树 / 复习树 / 体系树 · 展开或收起右侧树面板')],
          ['graduation-cap', t('进入复习区 · 打开独立复习窗口管理牌组与 FSRS 复习')],
          ['play', t('开始复习 · 在复习区启动或退出当前牌组 FSRS 复习')],
          ['book-open', t('待办 · 按优先级阅读主题与提取')],
          ['layers', t('进入体系区 · 打开独立体系窗口整理提取卡')],
          ['corner-up-left', t('返回待办区 · 回到主窗口并聚焦当前卡片')],
          ['panels-top-left', t('浏览卡片 · 打开当前分区对应的浏览窗口（待办 / 复习 / 体系）')],
          ['square-plus', t('添加卡片 · 在复习区直接向指定牌组添加卡片')],
          ['keyboard', t('快捷键 · 修改操作组合键')],
          ['settings', t('设置 · 外观、默认复习与待办设置')],
        ];
        for (const [name, text] of descriptions) {
          const row = document.createElement('div');
          row.className = 'function-description';
          const graphic = document.createElement('span');
          graphic.innerHTML = icon(name);
          const description = document.createElement('span');
          description.textContent = text;
          row.append(graphic, description);
          functions.append(row);
        }
        hint(
          t(
            '待办区目录标题右侧的黄色、绿色、蓝色按钮分别筛选主题、提取和检测卡；复习树与体系树各自只显示检测卡或提取卡。',
          ),
        );

        const dataGroup = section(t('数据'));
        const dataRow = document.createElement('div');
        dataRow.className = 'preference-optimize';

        const assetButton = document.createElement('button');
        assetButton.type = 'button';
        assetButton.textContent = t('附件管理…');
        assetButton.onclick = () => void openAttachmentManager();
        const assetOpen = document.createElement('button');
        assetOpen.type = 'button';
        assetOpen.textContent = t('打开附件目录');
        assetOpen.onclick = () =>
          void window.reading
            .request('assetUsage')
            .then((usage: any) => window.reading.request('openPath', { path: usage.dir }));
        dataRow.append(assetButton, assetOpen);
        const dataNote = preferenceHint('');
        const exportButton = document.createElement('button');
        exportButton.type = 'button';
        exportButton.textContent = t('导出快照…');
        exportButton.onclick = () =>
          void (async () => {
            exportButton.disabled = true;
            try {
              const result = await window.reading.exportSnapshot();
              dataNote.textContent = result.cancelled ? t('已取消') : t('已导出到：{0}', result.path);
            } catch (reason) {
              dataNote.textContent = reason instanceof Error ? reason.message : String(reason);
            } finally {
              exportButton.disabled = false;
            }
          })();
        const importButton = document.createElement('button');
        importButton.type = 'button';
        importButton.textContent = t('导入快照…（替换资料库并重启）');
        importButton.onclick = () =>
          void (async () => {
            importButton.disabled = true;
            try {
              const result = await window.reading.importSnapshot();
              dataNote.textContent = result.cancelled ? t('已取消') : t('导入完成，正在重启…');
            } catch (reason) {
              dataNote.textContent = reason instanceof Error ? reason.message : String(reason);
            } finally {
              importButton.disabled = false;
            }
          })();
        const ankiButton = document.createElement('button');
        ankiButton.type = 'button';
        ankiButton.textContent = t('导入或补导 Anki…');
        ankiButton.onclick = async () => {
          ankiButton.disabled = true;
          try {
            const result = await window.reading.request<{ cards: number; missingMedia: string[] } | null>(
              'importAnkiBundle',
            );
            if (result)
              dataNote.textContent = t(
                '已核对 {0} 张 Anki 卡，仍缺 {1} 个附件。',
                result.cards,
                result.missingMedia.length,
              );
          } catch (error) {
            dataNote.textContent = String(error);
          } finally {
            ankiButton.disabled = false;
          }
        };
        dataRow.append(exportButton, importButton, ankiButton, dataNote);
        dataGroup.append(dataRow);
        hint(
          t(
            '快照包含 data\\library\\ 的全部内容（资料库 + 附件），可拷贝到 Windows/Linux 另一台机器后用「导入快照」恢复；导入会先备份当前资料库再替换。',
          ),
        );
      } else if (this.tab === 'reading') {
        limitField(t('每天最多待办'), 'readingPerDay');
        hint(t('读完、稍后和完成各占一张额度，置于末尾不占额度。每日额度在设置的日切时间重置。'));
        field(t('首次阅读间隔（天）'), 'readingInitialDays', 'number', undefined, [0, 3650, 0.1]);
        field(t('「稍后」固定延期（天）'), 'readingLaterDays', 'number', undefined, [1, 36500, 1]);
        hint(t('填 0 时沿用间隔增长。填正数时按固定天数延期，保留原阅读间隔和次数。'));
        field(t('默认优先级（1 高，9 低）'), 'defaultPriority', 'number', undefined, [1, 9, 1]);
        field(t('高低优先级的待办权重比'), 'priorityRatio', 'number', undefined, [1, 100, 0.1]);
        if (this.node && this.node.kind !== 'folder' && this.node.kind !== 'cloze') {
          const projectGroup = section(t('当前项目 · {0}', this.node.title));
          const row = document.createElement('label');
          row.className = 'setting-row';
          const label = document.createElement('span');
          label.textContent = t('当前项目优先级');
          const select = document.createElement('select');
          select.id = 'node-priority';
          select.setAttribute('aria-label', t('当前项目优先级'));
          for (const [value, name] of [
            ['', t('继承父级／默认')],
            ['0', t('0 · 优先处理')],
            ...Array.from({ length: 9 }, (_, i) => [String(i + 1), String(i + 1)]),
          ]) {
            const option = document.createElement('option');
            option.value = value;
            option.textContent = name;
            select.append(option);
          }
          select.value = this.priority;
          select.onchange = () => void commit();
          row.append(label, select);
          projectGroup.append(row);
        }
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
      } else if (this.tab === 'backup') {
        renderBackup(body, { hint, section });
      } else if (this.tab === 'files') {
        hint(
          t(
            '用快捷键 Alt+A 新建主题、且没有选中卡片时，会直接创建在下面选定的「默认文件夹」里；选「跟随当前选中」则用待办树里选中的文件夹。',
          ),
        );
        const select = document.createElement('select');
        select.setAttribute('aria-label', t('默认文件夹'));
        const none = document.createElement('option');
        none.value = '';
        none.textContent = t('跟随当前选中');
        select.append(none);
        const row = document.createElement('label');
        row.className = 'setting-row';
        const label = document.createElement('span');
        label.textContent = t('新建主题的默认文件夹');
        row.append(label, select);
        (currentCard || body).append(row);
        void (async () => {
          const raw =
            await window.reading.request<Array<{ id: string; title: string; parentId: string | null }>>('folders');
          const byId = new Map(raw.map(folder => [folder.id, folder]));
          const pathOf = (start: any) => {
            const parts: string[] = [];
            const seen = new Set<string>();
            let cursor = start;
            while (cursor && !seen.has(cursor.id)) {
              seen.add(cursor.id);
              parts.unshift(cursor.title);
              cursor = cursor.parentId ? byId.get(cursor.parentId) : null;
            }
            return parts.join('/');
          };
          for (const folder of raw.slice().sort((a, b) => pathOf(a).localeCompare(pathOf(b)))) {
            const option = document.createElement('option');
            option.value = folder.id;
            option.textContent = pathOf(folder);
            select.append(option);
          }
          try {
            const saved = await window.reading.request<{ folderId?: string } | null>('settingGet', {
              key: 'defaultTopicFolder',
            });
            select.value = saved?.folderId || '';
          } catch {}
        })();
        select.onchange = () =>
          void window.reading.request('settingSet', {
            key: 'defaultTopicFolder',
            value: select.value ? { folderId: select.value } : null,
          });
        hint(
          t(
            '「移至…」：右键任意卡片/文件夹 →「移至…」，输入或用 ↑↓ 选父级目录（输入框里可用 / 逐级定位，例如 Anime/1），回车即移动，之后待办树会自动展开并选中这张卡片。',
          ),
        );
      } else if (this.tab === 'trash') {
        renderTrash({
          hint,
          section,
          field,
          retentionDays: () => this.draft.settings.trashRetentionDays,
          closePreferences: () => this.dialog.close(),
        });
      } else if (this.tab === 'contextMenu') {
        body.append(contextMenuPreferences());
      } else if (this.tab === 'help') {
        body.append(renderHelp());
      }
    }

    commit = async () => {
      try {
        this.collect();
        const limits = this.collectLimits();
        if (this.deck) {
          const previous = this.deck,
            reviewTab = this.tab === 'review';
          if (this.tab === 'reading' && this.node)
            await this.applyPriority(this.node, this.priority === '' ? null : Number(this.priority));
          if (!reviewTab && this.tab !== 'reading') return;
          const inherited = previous.inherited as Record<string, unknown>,
            effective = previous.effective as Record<string, unknown>;
          const overrides: Record<string, unknown> = { ...previous.overrides };
          if (reviewTab)
            for (const key of REVIEW_KEYS) {
              if (DAILY_LIMIT_KEYS.some(limit => limit === key)) continue;
              if (Object.hasOwn(overrides, key) || JSON.stringify(effective[key]) !== JSON.stringify(inherited[key]))
                overrides[key] = effective[key];
            }
          for (const [key, value] of Object.entries(limits)) {
            if (value === undefined) delete overrides[key];
            else overrides[key] = value;
          }
          if (JSON.stringify(overrides) !== JSON.stringify(previous.overrides ?? {})) {
            const result = await this.applyDeck(
              previous.folderId,
              Object.keys(overrides).length ? (overrides as Partial<ReviewSettings>) : null,
            );
            if (this.deck === previous) {
              this.deck = result;
              if (
                reviewTab &&
                REVIEW_KEYS.some(
                  key =>
                    !DAILY_LIMIT_KEYS.some(limit => limit === key) &&
                    JSON.stringify(result.effective[key]) !== JSON.stringify(effective[key]),
                )
              )
                this.render();
            }
          }
        } else {
          Object.assign(this.draft.settings, limits);
          this.draft = await this.apply(
            this.draft,
            this.tab === 'reading' ? this.node : null,
            this.priority === '' ? null : Number(this.priority),
          );
        }
        error.hidden = true;
      } catch (reason) {
        error.textContent = reason instanceof Error ? reason.message : String(reason);
        error.hidden = false;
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
        peers: (state.config.peers || []).map((peer: any) =>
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
  private collectLimits(): Partial<Record<DailyLimitKey, DailyLimit | undefined>> {
    const limits: Partial<Record<DailyLimitKey, DailyLimit | undefined>> = {};
    for (const mode of this.content.querySelectorAll<HTMLSelectElement>('[data-daily-limit]')) {
      const key = mode.dataset.dailyLimit as DailyLimitKey;
      const input = mode.parentElement!.querySelector<HTMLInputElement>('[data-daily-limit-count]')!;
      if (mode.value === 'count' && !input.checkValidity()) throw Error(t('每日上限请输入 0 到 10000 之间的整数。'));
      limits[key] = mode.value === 'inherit' ? undefined : mode.value === 'unlimited' ? null : input.valueAsNumber;
    }
    return limits;
  }
  private collect() {
    for (const element of this.content.querySelectorAll<HTMLInputElement | HTMLSelectElement>('[data-setting]')) {
      const key = element.dataset.setting as keyof StudySettings;
      const value =
        element instanceof HTMLInputElement && element.type === 'checkbox'
          ? element.checked
          : element instanceof HTMLInputElement
            ? element.type === 'text'
              ? element.value
              : Number(element.value)
            : element.value;
      if (this.deck) {
        if (!this.inherit) (this.deck.effective as any)[key] = value;
      } else (this.draft.settings as any)[key] = value;
    }
    for (const element of this.content.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[data-memory]')) {
      if (element.disabled) continue;
      const key = element.dataset.memory as 'learningSteps' | 'relearningSteps' | 'fsrsWeights';
      const target = this.deck ? this.deck.effective : this.draft.settings;
      if (key === 'fsrsWeights') {
        const values = element.value
          .trim()
          .replace(/[\[\]]/g, '')
          .split(/[\s,，]+/)
          .filter(Boolean)
          .map(Number);
        (target as any)[key] = values;
        continue;
      }

      const steps = element.value
        .trim()
        .replace(/[\[\]]/g, '')
        .split(/[\s,，]+/)
        .filter(Boolean)
        .map(token => {
          const match = token.match(/^([\d.]+)([smhd])?$/i);
          if (!match) return null;
          return match[1] + (match[2] ? match[2].toLowerCase() : 'm');
        })
        .filter((step): step is string => !!step);
      (target as any)[key] = steps;
    }
    const select = this.content.querySelector<HTMLSelectElement>('#node-priority');
    if (select) this.priority = select.value;
  }
}
