/** 统计分析弹窗控制器：汇总学习数据、筛选卡片并渲染图表。 */
import { t, getLocale } from '../../core/i18n';
import { isReviewDeckId } from '../../core/model';
import type * as M from '../../core/model';
import { openCardInfo } from './statistics-card';
import * as charts from './statistics-charts';
import { dayKey } from './statistics-calendar';
import { renderSimpleChart } from './statistics-simple-chart';
const el = (tag: string, text = '', className = '') => {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  if (tag === 'button' || tag === 'summary') node.tabIndex = -1;
  return node;
};
const date = (value: string | number | Date | null | undefined) =>
  value ? new Date(value).toLocaleString(getLocale()) : '—';
const number = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(3)).toString() : '—';
export class StatisticsDialog {
  private dialog = document.createElement('dialog');
  private sequence = 0;
  private content = document.createElement('div');
  private footer = document.createElement('div');
  private historyCleanup: (() => void) | null = null;
  private sectionOpen = new Map<string, boolean>();
  private activeCard: { id: string; horizon: number } | null = null;
  private readonly studyRequest: M.StudyRequest;
  constructor(
    private request: <T = unknown>(action: M.ActionName, payload?: unknown) => Promise<T>,
    private prerequisiteChanged: (change: M.PrerequisiteChange) => void,
    private embedded?: HTMLElement,
    private memoryTree?: (id: string) => HTMLElement | null,
  ) {
    this.studyRequest = request;
    if (embedded) {
      this.content.className = 'statistics-body browser-card-info';
      embedded.append(this.content);
      return;
    }
    this.dialog.id = 'statistics';
    this.content.className = 'statistics-body';
    this.footer.className = 'dialog-actions';
    const close = el('button', t('关闭'));
    close.onclick = () => {
      this.clear();
      this.dialog.close();
    };
    this.footer.append(close);
    this.dialog.append(this.content, this.footer);
    document.body.append(this.dialog);
  }
  clear() {
    charts.hideStatsTooltip();
    this.activeCard = null;
    this.sequence++;
    this.historyCleanup?.();
    this.historyCleanup = null;
    this.content.replaceChildren();
  }
  private begin(title: string) {
    charts.hideStatsTooltip();
    this.activeCard = null;
    this.historyCleanup?.();
    this.historyCleanup = null;
    this.content.replaceChildren();
    const header = el('div', '', 'statistics-heading'),
      heading = el('h3', title);
    header.append(heading);
    this.content.append(header);
    if (!this.embedded && !this.dialog.open) this.dialog.showModal();
  }
  private tabs(folderId: string | undefined, days: number, active: 'review' | 'reading') {
    const bar = el('div', '', 'statistics-tabs');
    for (const [key, label] of [
      ['review', t('复习统计')],
      ['reading', t('待办统计')],
    ] as const) {
      const button = el('button', label) as HTMLButtonElement;
      button.type = 'button';
      button.className = key === active ? 'is-active' : '';
      button.onclick = () => {
        if (key === active) return;
        if (key === 'review') void this.openOverview(folderId && isReviewDeckId(folderId) ? folderId : undefined, days);
        else void this.openReading(folderId && !isReviewDeckId(folderId) ? folderId : undefined, days);
      };
      bar.append(button);
    }
    this.content.append(bar);
  }
  private metric(host: HTMLElement, label: string, value: string | number | null | undefined) {
    const item = el('div', '', 'statistics-metric');
    item.append(el('small', label), el('strong', String(value ?? '—')));
    host.append(item);
  }

  private chart(
    title: string,
    points: Array<{ x: number; y: number; label: string }>,
    mode: 'line' | 'bars',
    maxY?: number,
    threshold?: number,
    color = 'var(--text-accent)',
  ) {
    return renderSimpleChart(title, points, mode, maxY, threshold, color);
  }

  private scopeBar(opts: {
    mode: 'review' | 'reading';
    folderId?: string;
    items: Array<{ id: string; path: string }>;
    span: 'year' | 'all';
    query: string;
    onChange: (next: { folderId?: string; span: 'year' | 'all'; query: string }) => void;
  }): HTMLElement {
    const bar = el('div', '', 'stats-scope-bar');
    const row1 = el('div', '', 'stats-scope-row');
    const allLabel = opts.mode === 'review' ? t('全部牌组') : t('全部目录');
    const spanGroup = `stats-span-${opts.mode}-${this.sequence}`;
    const selectedItem = opts.folderId ? opts.items.find(item => item.id === opts.folderId) : undefined;
    let currentFolderId = opts.folderId;

    const mkRadio = (name: string, labelText: string, checked: boolean, disabled: boolean, onSelect: () => void) => {
      const wrap = el('label', '', 'stats-radio-label');
      const input = document.createElement('input');
      input.type = 'radio';
      input.name = name;
      input.checked = checked;
      input.disabled = disabled;
      input.onchange = () => {
        if (input.checked) onSelect();
      };
      wrap.append(input, document.createTextNode(labelText));
      return wrap;
    };

    const emit = (folderId: string | undefined, span: 'year' | 'all', query: string) => {
      currentFolderId = folderId;
      opts.onChange({ folderId, span, query });
    };

    const picker = el('div', '', 'stats-scope-picker');
    const trigger = document.createElement('button');
    trigger.type = 'button';
    trigger.className = 'stats-picker-trigger';
    trigger.setAttribute('aria-haspopup', 'listbox');
    trigger.setAttribute('aria-expanded', 'false');
    const triggerLabel = el('span', selectedItem ? selectedItem.path : allLabel, 'stats-picker-label');
    const caret = el('span', '▾', 'stats-picker-caret');
    trigger.append(triggerLabel, caret);

    const popover = el('div', '', 'stats-picker-popover');
    popover.hidden = true;
    const filterInput = document.createElement('input');
    filterInput.type = 'search';
    filterInput.className = 'stats-picker-filter';
    filterInput.placeholder = opts.mode === 'review' ? t('筛选牌组…') : t('筛选目录…');
    const list = el('div', '', 'stats-picker-list');
    list.setAttribute('role', 'listbox');
    popover.append(filterInput, list);

    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'stats-search-input';
    search.value = opts.query;
    search.setAttribute('aria-label', t('搜索卡片'));
    search.placeholder = t('筛选语法（回车应用）');

    const closePopover = () => {
      popover.hidden = true;
      trigger.setAttribute('aria-expanded', 'false');
    };
    const renderOptions = () => {
      const kw = filterInput.value.trim().toLowerCase();
      list.replaceChildren();
      const addOpt = (id: string | undefined, label: string, depth = 0) => {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'stats-picker-item' + (id === currentFolderId ? ' is-selected' : '');
        btn.style.paddingLeft = `${10 + Math.min(depth, 5) * 14}px`;
        btn.textContent = label;
        btn.onclick = () => {
          closePopover();
          emit(id, opts.span, search.value.trim());
        };
        list.append(btn);
      };
      if (!kw || allLabel.toLowerCase().includes(kw)) addOpt(undefined, allLabel, 0);
      for (const item of opts.items) {
        if (kw && !item.path.toLowerCase().includes(kw)) continue;
        const parts = item.path.split(' / ');
        addOpt(item.id, kw ? item.path : (parts[parts.length - 1] ?? item.path), kw ? 0 : parts.length - 1);
      }
      if (!list.childElementCount) list.append(el('div', t('无匹配项'), 'stats-picker-empty'));
    };
    trigger.onclick = ev => {
      ev.stopPropagation();
      const nextOpen = popover.hidden;
      popover.hidden = !nextOpen;
      trigger.setAttribute('aria-expanded', String(nextOpen));
      if (nextOpen) {
        filterInput.value = '';
        renderOptions();
        filterInput.focus();
      }
    };
    filterInput.oninput = renderOptions;
    popover.onclick = ev => ev.stopPropagation();
    const onDocClick = (ev: MouseEvent) => {
      if (!picker.isConnected) {
        document.removeEventListener('click', onDocClick);
        return;
      }
      if (!popover.hidden && !picker.contains(ev.target as Node)) closePopover();
    };
    document.addEventListener('click', onDocClick);
    picker.append(trigger, popover);

    search.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        emit(currentFolderId, opts.span, search.value.trim());
      }
    });
    search.addEventListener('search', () => {
      if (!search.value.trim() && opts.query) emit(currentFolderId, opts.span, '');
    });

    row1.append(picker, search);

    const row2 = el('div', '', 'stats-scope-row');
    row2.append(
      mkRadio(spanGroup, t('近一年'), opts.span === 'year', false, () =>
        emit(currentFolderId, 'year', search.value.trim()),
      ),
      mkRadio(spanGroup, t('全部'), opts.span === 'all', false, () =>
        emit(currentFolderId, 'all', search.value.trim()),
      ),
    );

    bar.append(row1, row2);
    return bar;
  }
  async refreshCard() {
    if (!this.dialog.open || !this.activeCard) return;
    const { id, horizon } = this.activeCard,
      scroll = this.content.scrollTop;
    const refresh = this.openCard(id, horizon, true),
      sequence = this.sequence;
    await refresh;
    if (sequence === this.sequence) this.content.scrollTop = scroll;
  }
  async openCard(id: string, horizon = 180, refresh = false): Promise<void> {
    const owner = this;
    return openCardInfo(
      {
        dialog: this.dialog,
        content: this.content,
        sectionOpen: this.sectionOpen,
        get sequence() {
          return owner.sequence;
        },
        set sequence(v) {
          owner.sequence = v;
        },
        get activeCard() {
          return owner.activeCard;
        },
        set activeCard(v) {
          owner.activeCard = v;
        },
        studyRequest: this.studyRequest,
        request: this.request,
        prerequisiteChanged: this.prerequisiteChanged,
        memoryTree: this.memoryTree,
        embedded: this.embedded,
        get historyCleanup() {
          return owner.historyCleanup;
        },
        set historyCleanup(v) {
          owner.historyCleanup = v;
        },
        begin: title => this.begin(title),
        openCard: (cid, h, r) => this.openCard(cid, h, r),
        metric: (h, l, v) => this.metric(h, l, v),
        chart: (ti, p, m, my, th, c) => this.chart(ti, p, m, my, th, c),
        el,
        date,
        number,
      },
      id,
      horizon,
      refresh,
    );
  }
  private showLoadingIfClosed() {
    if (this.embedded) {
      if (!this.content.childElementCount) {
        this.begin(t('统计'));
        this.content.append(el('p', t('正在加载统计…'), 'preference-hint'));
      }
      return;
    }
    if (!this.dialog.open) {
      this.begin(t('统计'));
      this.content.append(el('p', t('正在加载统计…'), 'preference-hint'));
    }
  }
  private mountChunked(sequence: number, builders: Array<() => HTMLElement>) {
    let idx = 0;
    const step = () => {
      if (sequence !== this.sequence || (!this.embedded && !this.dialog.open)) return;
      const end = Math.min(builders.length, idx + 3);
      const frag = document.createDocumentFragment();
      while (idx < end) frag.append(builders[idx++]!());
      this.content.append(frag);
      if (idx < builders.length) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  async openOverview(folderId?: string, days = 30, options?: { span?: 'year' | 'all'; query?: string }) {
    const span = options?.span === 'all' ? 'all' : 'year';
    const query = options?.query ?? '';
    const sequence = ++this.sequence;
    this.showLoadingIfClosed();
    const data = await this.request<M.AnkiStatsPayload & { title: string }>('statistics', {
      folderId,
      days,
      span,
      query,
    });
    if (sequence !== this.sequence) return;
    this.begin(t('统计 · {0}', data.title));
    this.tabs(folderId, days, 'review');
    this.content.append(
      this.scopeBar({
        mode: 'review',
        folderId,
        items: data.decks || [],
        span,
        query,
        onChange: next => void this.openOverview(next.folderId, days, { span: next.span, query: next.query }),
      }),
      charts.renderTodayCard(data.todayDetail),
      charts.renderFutureDueCard(data.futureDue),
      charts.renderCalendarCard(data.calendar || {}, t('次复习'), data.studyToday),
    );
    this.mountChunked(sequence, [
      () => charts.renderReviewsCard(data.reviews, span),
      () => charts.renderCardCountsCard(data.cardCounts),
      () =>
        charts.renderIntervalDistributionCard(
          data.intervals,
          t('复习间隔'),
          t('复习卡片再次出现前的间隔。'),
          t('间隔中位数'),
        ),
      () =>
        charts.renderIntervalDistributionCard(
          data.stability,
          t('卡片记忆稳定期'),
          t('记忆可提取性下降至 90% 的时间间隔。'),
          t('记忆稳定期中位数'),
        ),
      () => charts.renderDifficultyCard(data.difficulty),
      () => charts.renderRetrievabilityCard(data.retrievability),
      () => charts.renderTrueRetentionCard(data.trueRetention, span),
      () => charts.renderHourlyCard(data.hourlyBreakdown, span),
      () => charts.renderAnswerButtonsCard(data.answerButtons, span),
      () => charts.renderAddedCard(data.addedDays, span),
    ]);
  }
  async openReading(folderId?: string, days = 30, options?: { span?: 'year' | 'all'; query?: string }) {
    const span = options?.span === 'all' ? 'all' : 'year';
    const query = options?.query ?? '';
    const sequence = ++this.sequence;
    this.showLoadingIfClosed();
    const data = await this.request<M.ReadingStatsPayload>('readingStatistics', { folderId, days, span, query });
    if (sequence !== this.sequence) return;
    this.begin(t('统计 · {0}', data.title));
    this.tabs(folderId, days, 'reading');
    this.content.append(
      this.scopeBar({
        mode: 'reading',
        folderId,
        items: data.folders || [],
        span,
        query,
        onChange: next => void this.openReading(next.folderId, days, { span: next.span, query: next.query }),
      }),
      charts.renderReadingTodayCard(data.todayDetail),
      charts.renderCalendarCard(data.calendar || {}, t('次待办'), data.studyToday),
      charts.renderTodoCountsCard(data.todoCounts),
    );
    const forecast = (data.forecast || []) as Array<{ day: string; count: number }>;
    const dateKey = (offset: number) => dayKey(data.studyToday, offset);
    const forecastByDay = new Map(forecast.map(row => [row.day, row.count]));
    const value = (offset: number) => Number(forecastByDay.get(dateKey(offset)) || 0);
    const backlog = forecast.reduce((sum, row) => (row.day < data.studyToday ? sum + row.count : sum), 0);
    const total = forecast.reduce((sum, row) => (row.day > data.studyToday ? sum + row.count : sum), 0);
    const actions = Number(data.actions?.reduce?.((sum: number, row) => sum + Number(row.count || 0), 0) || 0);
    const series = (length: number, from: number, lookup: (day: number) => number) =>
      Array.from({ length }, (_, x) => ({ x, y: lookup(from + x), label: dateKey(from + x) }));
    const daily = (data.daily || []) as Array<{ day: string; actions: number; reads: number }>;
    const actionsByDay = new Map(daily.map(row => [row.day, row.actions]));
    const actionRows = series(days, 1 - days, offset => Number(actionsByDay.get(dateKey(offset)) || 0));
    const forecastCard = charts.makeCard(t('到期预测'));
    forecastCard.body.append(
      this.chart(
        t('将来要到期的待办（30 天）'),
        series(30, 0, value),
        'bars',
        undefined,
        undefined,
        'var(--text-accent)',
      ),
      charts.renderSummaryTable([
        [t('历史积压'), String(backlog)],
        [t('今天到期'), String(value(0))],
        [t('明天到期'), String(value(1))],
        [t('未来到期待办'), String(total)],
      ]),
    );
    const dailyCard = charts.makeCard(t('每日待办动作'));
    dailyCard.body.append(
      this.chart(t('每日阅读动作（{0} 天）', days), actionRows, 'bars'),
      charts.renderSummaryTable([
        [t('期间待办动作'), String(actions)],
        [t('读完 / 稍后 / 完成'), `${data.read ?? 0} / ${data.later ?? 0} / ${data.done ?? 0}`],
        [t('处理天数'), `${data.studiedDays ?? 0} / ${days}`],
        [t('平均（只计处理天）'), data.studiedDays ? t('{0} 次/天', number(actions / data.studiedDays)) : '—'],
      ]),
    );
    this.content.append(forecastCard.card, dailyCard.card);
  }
}
