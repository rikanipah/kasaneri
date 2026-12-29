/** 设置窗口的字段工厂与外观、复习、待办（含牌组覆盖）页签构建。 */
import { renderFolderLater } from './later-settings';
import { t } from '../../core/i18n';
import type { DeckConfiguration, TreeNode } from '../../core/model';
import type { DailyLimitKey, ReviewSettings, StudySettings } from '../../core/settings';

export interface PreferencesTabHost {
  ascendingTodoPriority?: boolean;
  readonly deck: DeckConfiguration | null;
  inherit: boolean;
  readonly draftSettings: StudySettings;
  readonly node: TreeNode | null;
  readonly priority: string;
  container(): HTMLElement;
  rerender(): void;
  collect(): void;
  commit(): Promise<void>;
}

export function createPreferenceField(host: PreferencesTabHost) {
  return (
    label: string,
    key: keyof StudySettings,
    type: 'number' | 'select' | 'checkbox' | 'text',
    options?: Array<[string, string]>,
    limits?: [number, number, number],
  ): void => {
    if (host.deck && host.inherit) return;
    const row = document.createElement('label');
    row.className = 'setting-row';
    const text = document.createElement('span');
    text.textContent = label;
    const input = type === 'select' ? document.createElement('select') : document.createElement('input');
    input.dataset.setting = key;
    input.setAttribute('aria-label', label);
    const value = host.deck
      ? (host.inherit ? host.deck.inherited : host.deck.effective)[key as keyof ReviewSettings]
      : host.draftSettings[key];
    if (input instanceof HTMLSelectElement) {
      for (const [val, name] of options || []) {
        const item = document.createElement('option');
        item.value = val;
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
    input.disabled = !!host.deck && host.inherit;
    input.addEventListener('change', () => {
      if (key === 'shareEasyDays') {
        void host.commit().then(() => host.rerender());
        return;
      }
      void host.commit();
      if (key === 'enableShortTerm' || key === 'rescheduleOnChange') host.rerender();
    });
    row.append(text, input);
    host.container().append(row);
  };
}

export function createDailyLimitField(host: PreferencesTabHost) {
  return (label: string, key: DailyLimitKey): void => {
    const row = document.createElement('div');
    row.className = 'setting-row';
    const text = document.createElement('span');
    text.textContent = label;
    const control = document.createElement('span');
    control.className = 'daily-limit-control';
    const mode = document.createElement('select');
    mode.dataset.dailyLimit = key;
    mode.setAttribute('aria-label', label);
    if (host.deck) {
      const inherited = host.deck.inherited[key];
      mode.add(new Option(t('继承（{0}）', inherited === null ? t('不限') : inherited), 'inherit'));
    }
    mode.add(new Option(t('不限'), 'unlimited'));
    mode.add(new Option(t('指定张数'), 'count'));
    const value = host.deck ? host.deck.overrides?.[key] : host.draftSettings[key];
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
      void host.commit();
    };
    count.onchange = () => void host.commit();
    control.append(mode, count);
    row.append(text, control);
    host.container().append(row);
  };
}

export interface ReviewSettingsInput {
  deck: DeckConfiguration | null;
  inherit: boolean;
  profile: ReviewSettings;
  container: () => HTMLElement;
  section: (title: string) => HTMLElement;
  hint: (text: string) => void;
  field: ReturnType<typeof createPreferenceField>;
  limitField: (label: string, key: DailyLimitKey) => void;
  collect: () => void;
  rerender: () => void;
  breakInherit: () => void;
}

function renderEasyDays(host: PreferencesTabHost, key: 'easyDays' | 'readingEasyDays') {
  const days = host.deck ? host.deck.effective.easyDays : host.draftSettings[key];
  const labels = [t('周一'), t('周二'), t('周三'), t('周四'), t('周五'), t('周六'), t('周日')];
  days.forEach((weight, index) => {
    const row = document.createElement('label');
    row.className = 'setting-row';
    const day = document.createElement('span');
    day.textContent = labels[index];
    const select = document.createElement('select');
    select.dataset.easyDay = key;
    select.dataset.weekday = String(index);
    select.setAttribute('aria-label', labels[index]);
    select.add(new Option(t('正常'), '1'));
    select.add(new Option(t('减少'), '0.5'));
    select.add(new Option(t('尽量少排'), '0.0001'));
    if (![1, 0.5, 0.0001].includes(weight)) select.add(new Option(String(weight), String(weight)));
    select.value = String(weight);
    select.onchange = () => void host.commit();
    row.append(day, select);
    host.container().append(row);
  });
}

export function renderReviewTab(
  host: PreferencesTabHost,
  section: (title: string) => HTMLElement,
  hint: (text: string) => void,
  field: ReturnType<typeof createPreferenceField>,
  limitField: (label: string, key: DailyLimitKey) => void,
  renderReview: (input: ReviewSettingsInput) => void,
): void {
  const profile = host.deck ? (host.inherit ? host.deck.inherited : host.deck.effective) : host.draftSettings;
  renderReview({
    deck: host.deck,
    inherit: host.inherit,
    profile,
    container: host.container,
    section,
    hint,
    field,
    limitField,
    collect: () => host.collect(),
    rerender: () => host.rerender(),
    breakInherit: () => {
      if (host.deck) {
        host.inherit = false;
        host.deck.effective = { ...host.deck.inherited };
      }
    },
  });
  if (!host.deck || !host.inherit) {
    section(t('复习轻松日'));
    hint(t('启用负载均衡后，在允许的日期范围内少排复习。'));
    renderEasyDays(host, 'easyDays');
  }
}

// 只在打开外观页时查询本机字体。未授权时保留当前选择和常用字体。
async function fillFontFamilies(select: HTMLSelectElement) {
  const local = window as Window & { queryLocalFonts?: () => Promise<Array<{ family: string }>> };
  let families: string[] = [];
  try {
    const fonts = await local.queryLocalFonts?.();
    if (fonts) families = fonts.map(font => font.family);
  } catch {
    // 有些环境不允许枚举本机字体。
  }
  if (!families.length) families = ['Microsoft YaHei UI', 'SimSun', 'Noto Sans CJK SC', 'Arial', 'Georgia', 'Consolas'];
  const existing = new Set(Array.from(select.options, option => option.value));
  const options = document.createDocumentFragment();
  for (const family of [...new Set(families)].sort((a, b) => a.localeCompare(b))) {
    if (family && family.length <= 160 && !existing.has(family)) options.append(new Option(family, family));
  }
  select.append(options);
}

export function renderAppearanceTab(
  host: PreferencesTabHost,
  section: (title: string) => HTMLElement,
  hint: (text: string) => void,
  field: ReturnType<typeof createPreferenceField>,
): void {
  section(t('主题'));
  field(t('界面主题'), 'theme', 'select', [
    ['dark', t('深色')],
    ['light', t('浅色')],
    ['system', t('跟随系统')],
  ]);
  const row = document.createElement('label');
  row.className = 'setting-row';
  const style = document.createElement('select');
  const label = t('深色评分按钮亮度');
  style.setAttribute('aria-label', label);
  for (const id of ['s1', 's2', 's3', 's4']) style.add(new Option(id.toUpperCase(), id));
  style.value = document.documentElement.dataset.darkGradeStyle || 's3';
  const status = document.createElement('small');
  status.setAttribute('role', 'alert');
  style.onchange = async () => {
    style.disabled = true;
    try {
      await window.reading.uiStateSet('darkGradeStyle', style.value);
      status.textContent = '';
    } catch (error) {
      style.value = document.documentElement.dataset.darkGradeStyle || 's3';
      status.textContent = String(error);
    } finally {
      style.disabled = false;
    }
  };
  row.append(label, style, status);
  host.container().append(row);
  section(t('文字'));
  const current = host.draftSettings.fontFamily;
  const fonts: Array<[string, string]> = [['', t('默认字体')]];
  if (current) fonts.push([current, current]);
  field(t('正文字体'), 'fontFamily', 'select', fonts);
  const select = host.container().querySelector<HTMLSelectElement>('[data-setting="fontFamily"]');
  if (select) void fillFontFamilies(select);
  field(t('正文字号'), 'fontSize', 'number', undefined, [10, 48, 1]);
  hint(t('工作区正文与卡片内容的字号（10–48px）。Ctrl+滚轮也能临时缩放。'));
  field(t('字间距（px）'), 'letterSpacing', 'number', undefined, [-1, 10, 0.5]);
  hint(t('字间距可设为 −1 至 10 像素，设为 0 恢复默认。'));
  const treeSec = section(t('目录树缩放'));
  const BOUNDS_KEY = 'kn.dirTreeZoomBounds.v1';
  const loadBounds = () => {
    try {
      const raw = JSON.parse(localStorage.getItem(BOUNDS_KEY) || 'null');
      const maxPct = Math.max(60, Math.min(120, Math.round((Number(raw?.max) || 1) * 100)));
      const minPct = Math.max(35, Math.min(maxPct, Math.round((Number(raw?.min) || 0.55) * 100)));
      return { minPct, maxPct };
    } catch {
      return { minPct: 55, maxPct: 100 };
    }
  };
  const bounds = loadBounds();
  const makeZoomRow = (labelText: string, value: number, min: number, max: number, onChange: (pct: number) => void) => {
    const row = document.createElement('label');
    row.className = 'preference-row';
    const span = document.createElement('span');
    span.textContent = labelText;
    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(min);
    input.max = String(max);
    input.step = '5';
    input.value = String(value);
    input.onchange = () => {
      const v = Math.max(min, Math.min(max, Math.round(Number(input.value) || value)));
      input.value = String(v);
      onChange(v);
    };
    row.append(span, input);
    treeSec.append(row);
    return input;
  };
  const saveBounds = (minPct: number, maxPct: number) => {
    const clampedMax = Math.max(60, Math.min(120, maxPct));
    const clampedMin = Math.max(35, Math.min(clampedMax, minPct));
    try {
      localStorage.setItem(BOUNDS_KEY, JSON.stringify({ min: clampedMin / 100, max: clampedMax / 100 }));
    } catch {}
    window.dispatchEvent(new CustomEvent('kn-tree-zoom-bounds'));
  };
  let minInput: HTMLInputElement;
  let maxInput: HTMLInputElement;
  maxInput = makeZoomRow(t('目录树默认/最大缩放（%）'), bounds.maxPct, 60, 120, v => {
    const curMin = Math.min(v, Number(minInput.value) || 55);
    minInput.value = String(curMin);
    saveBounds(curMin, v);
  });
  minInput = makeZoomRow(t('目录树最小缩放（%）'), bounds.minPct, 35, 100, v => {
    const curMax = Math.max(v, Number(maxInput.value) || 100);
    maxInput.value = String(curMax);
    saveBounds(v, curMax);
  });
  hint(t('控制目录树 Ctrl+滚轮 / Ctrl+± 缩放的默认上限（默认 100%）与最小下限（默认 55%）。'));
  const custom = section(t('自定义样式'));
  const cssArea = document.createElement('textarea');
  cssArea.className = 'preference-css';
  cssArea.spellcheck = false;
  cssArea.setAttribute('aria-label', t('自定义样式'));
  cssArea.value = host.draftSettings.customCss || '';
  cssArea.oninput = () => {
    host.draftSettings.customCss = cssArea.value;
  };
  cssArea.onchange = () => void host.commit();
  custom.append(cssArea);
  hint(
    t(
      '写标准 CSS（变量、选择器都行），保存后立即生效，留空表示不用。常用变量：--accent / --background-primary / --border / --text-normal。',
    ),
  );
}

export function renderGlobalReadingTab(
  host: PreferencesTabHost,
  section: (title: string) => HTMLElement,
  hint: (text: string) => void,
  field: ReturnType<typeof createPreferenceField>,
  limitField: (label: string, key: DailyLimitKey) => void,
): void {
  renderFolderLater(host, section, hint);
  section(t('默认待办'));
  limitField(t('每天最多待办'), 'readingPerDay');
  hint(t('读完、稍后和完成各占一张额度，置于末尾不占额度。每日额度在设置的日切时间重置。'));
  field(
    host.ascendingTodoPriority ? t('读完初始间隔（天）') : t('首次阅读间隔（天）'),
    'readingInitialDays',
    'number',
    undefined,
    [host.ascendingTodoPriority ? 1 : 0, 3650, 0.1],
  );
  field(
    host.ascendingTodoPriority ? t('稍后初始间隔（天）') : t('「稍后」固定延期（天）'),
    'readingLaterDays',
    'number',
    undefined,
    [1, 36500, 1],
  );
  if (!host.ascendingTodoPriority) hint(t('填 0 时沿用间隔增长。填正数时按固定天数延期，保留原阅读间隔和次数。'));
  field(t('新卡片首次推送等待时间（天）'), 'newCardWaitDays', 'number', undefined, [0, 3650, 1]);
  field(t('新卡片排序基准间隔（天）'), 'newCardSortBaseDays', 'number', undefined, [1, 36500, 1]);
  hint(
    t('待办暂停与 leech 自动暂停从触发当天按新卡片进入待办排程，等待时间决定首次到期日，排序基准间隔用于相对逾期率。'),
  );
  field(
    host.ascendingTodoPriority ? t('归零后的默认优先度（1 低，10 高）') : t('默认优先级（1 高，9 低）'),
    'defaultPriority',
    'number',
    undefined,
    [1, host.ascendingTodoPriority ? 10 : 9, 1],
  );
  if (host.ascendingTodoPriority) {
    section(t('待办轻松日'));
    field(t('待办间隔抖动'), 'readingFuzz', 'checkbox');
    field(t('待办与复习保持一致'), 'shareEasyDays', 'checkbox');
    hint(t('开启抖动后，在允许的日期范围内避开轻松日并均衡待办量。已到期的卡片不变。'));
    if (host.draftSettings.shareEasyDays) hint(t('共用默认复习的轻松日设置。取消勾选可单独设置待办。'));
    else renderEasyDays(host, 'readingEasyDays');
  }
  section(t('稍后累计提醒'));
  field(t('稍后累计阈值'), 'laterThreshold', 'number', undefined, [0, 1000000, 1]);
  field(t('达到稍后阈值时'), 'laterAction', 'select', [
    ['hold', t('标注并进入留存判断')],
    ['tag', t('只标注')],
  ]);
  hint(t('默认第 8 次标注 later(8)，之后每增加半个阈值再次触发，向上取整。0 表示关闭。'));
  if (host.node && host.node.kind !== 'folder' && (host.ascendingTodoPriority || host.node.kind !== 'cloze')) {
    const projectGroup = section(t('当前项目 · {0}', host.node.title));
    const row = document.createElement('label');
    row.className = 'setting-row';
    const label = document.createElement('span');
    label.textContent = t('当前项目优先级');
    const select = document.createElement('select');
    select.id = 'node-priority';
    select.setAttribute('aria-label', t('当前项目优先级'));
    for (const [value, name] of host.ascendingTodoPriority
      ? [...Array.from({ length: 10 }, (_, i) => [String(10 - i), String(10 - i)]), ['0', t('0 · 未设置')]]
      : [
          ['', t('继承父级／默认')],
          ['0', t('0 · 优先处理')],
          ...Array.from({ length: 9 }, (_, i) => [String(i + 1), String(i + 1)]),
        ]) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = name;
      select.append(option);
    }
    select.value = host.priority || (host.ascendingTodoPriority ? '5' : '');
    select.onchange = () => void host.commit();
    row.append(label, select);
    projectGroup.append(row);
  }
}
