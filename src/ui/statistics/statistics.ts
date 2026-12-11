/** 统计分析弹窗控制器：汇总学习数据、筛选卡片并渲染图表。 */
import { t, getLocale } from '../../core/i18n';
import { isReviewDeckId } from '../../core/model';
import type { ActionName, PrerequisiteChange } from '../../core/model';
import type { StudyRequest } from '../../study/contracts';
import { tagLabel } from '../../core/tags';
import { prerequisiteSection } from '../primitives';
import {
  hideStatsTooltip,
  renderAddedCard,
  renderAnswerButtonsCard,
  renderCalendarCard,
  renderCardCountsCard,
  renderDifficultyCard,
  renderFutureDueCard,
  renderHourlyCard,
  renderIntervalDistributionCard,
  renderReadingTodayCard,
  renderRetrievabilityCard,
  renderReviewsCard,
  renderTodayCard,
  renderTrueRetentionCard,
} from './statistics-charts';

/** 图表用的日键（本地时区，按 offset 天偏移）。原来两张图各写了一份。 */
function dayKey(offset: number): string {
  const time = new Date(Date.now() + offset * 86400000);
  return [
    time.getFullYear(),
    String(time.getMonth() + 1).padStart(2, '0'),
    String(time.getDate()).padStart(2, '0'),
  ].join('-');
}

const el = (tag: string, text = '', className = '') => {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  if (tag === 'button' || tag === 'summary') node.tabIndex = -1;
  return node;
};
const date = (value: any) => (value ? new Date(value).toLocaleString(getLocale()) : '—');
const number = (value: any) =>
  typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(3)).toString() : '—';
export class StatisticsDialog {
  private dialog = document.createElement('dialog');
  private sequence = 0;
  private content = document.createElement('div');
  private footer = document.createElement('div');
  private historyCleanup: (() => void) | null = null;
  private sectionOpen = new Map<string, boolean>();
  private activeCard: { id: string; horizon: number } | null = null;
  private readonly studyRequest: StudyRequest;
  constructor(
    private request: (action: ActionName, payload?: any) => Promise<any>,
    private prerequisiteChanged: (change: PrerequisiteChange) => void,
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
    hideStatsTooltip();
    this.activeCard = null;
    this.sequence++;
    this.historyCleanup?.();
    this.historyCleanup = null;
    this.content.replaceChildren();
  }
  private begin(title: string) {
    hideStatsTooltip();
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
  private metric(host: HTMLElement, label: string, value: any) {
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
    const section = el('section', '', 'statistics-chart');
    section.append(el('h4', title));
    if (!points.length) {
      const empty = el('p', t('暂无数据'), 'preference-hint');
      section.append(empty);
      return section;
    }
    const ns = 'http://www.w3.org/2000/svg',
      svg = document.createElementNS(ns, 'svg');
    const width = 800,
      height = 240,
      left = 58,
      right = 780,
      top = 12,
      bottom = 206;
    svg.setAttribute('viewBox', `0 0 ${width} ${height}`);
    svg.setAttribute('role', 'img');
    svg.setAttribute('aria-label', title);
    const shape = (tag: string, attrs: Record<string, string | number>, text?: string) => {
      const node = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      if (text) node.textContent = text;
      svg.append(node);
      return node;
    };
    const rawMax = maxY || Math.max(1, ...points.map(p => p.y));

    const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(1, rawMax)))),
      normalized = rawMax / magnitude;
    const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
    const max = Math.max(step, Math.ceil(rawMax / step) * step);
    const xMax = Math.max(1, ...points.map(p => p.x)),
      band = (right - left) / Math.max(1, points.length);
    const x = (index: number) => left + band * (index + 0.5),
      y = (v: number) => bottom - (v / max) * (bottom - top);
    for (let i = 0; i <= 4; i++) {
      const value = (max * i) / 4;
      shape('line', { x1: left, x2: right, y1: y(value), y2: y(value), stroke: 'var(--border)', 'stroke-width': 1 });
      shape(
        'text',
        { x: left - 8, y: y(value) + 4, 'text-anchor': 'end', fill: 'var(--text-muted)', 'font-size': 11 },
        number(value),
      );
    }
    if (threshold !== undefined)
      shape('line', {
        x1: left,
        x2: right,
        y1: y(threshold),
        y2: y(threshold),
        stroke: '#d5b56b',
        'stroke-dasharray': '5 4',
      });
    if (mode === 'line')
      shape('path', {
        d: points.map((point, index) => (index ? 'L' : 'M') + x(index) + ',' + y(point.y)).join(' '),
        stroke: color,
        'stroke-width': 2,
        fill: 'none',
      });
    const barWidth = Math.max(2, Math.min(26, band * 0.62));
    const pointElements = points.map((point, index) => {
      const element =
        mode === 'bars'
          ? shape('rect', {
              x: x(index) - barWidth / 2,
              y: y(point.y),
              width: barWidth,
              height: Math.max(0, bottom - y(point.y)),
              rx: 2,
              fill: color,
              'fill-opacity': 0.7,
            })
          : shape('circle', { cx: x(index), cy: y(point.y), r: 3.2, fill: color });
      element.setAttribute('data-index', String(index));
      element.setAttribute('class', 'statistics-point');
      return element;
    });

    const overlay = shape('rect', { x: left, y: top, width: right - left, height: bottom - top, fill: 'transparent' });
    const tooltip = el('div', '', 'statistics-tooltip');
    tooltip.hidden = true;
    section.append(tooltip);
    let activeIndex = -1;
    overlay.addEventListener('mousemove', event => {
      const rect = svg.getBoundingClientRect(),
        scale = width / rect.width;
      const svgX = (event.clientX - rect.left) * scale;
      const index = Math.max(0, Math.min(points.length - 1, Math.floor((svgX - left) / band)));
      if (index !== activeIndex) {
        pointElements[activeIndex]?.setAttribute('fill-opacity', mode === 'bars' ? '0.7' : '1');
        pointElements[index].setAttribute('fill-opacity', '0.92');
        activeIndex = index;
        const point = points[index]!;
        tooltip.hidden = false;
        tooltip.textContent = point.label + '：' + number(point.y);
      }
      const bounds = section.getBoundingClientRect();
      const localX = event.clientX - bounds.left,
        localY = event.clientY - bounds.top;
      tooltip.style.left = Math.min(Math.max(8, localX + 12), section.clientWidth - 140) + 'px';
      tooltip.style.top = Math.max(8, localY - 34) + 'px';
    });
    overlay.addEventListener('mouseleave', () => {
      pointElements[activeIndex]?.setAttribute('fill-opacity', mode === 'bars' ? '0.7' : '1');
      activeIndex = -1;
      tooltip.hidden = true;
    });
    if (points.length) {
      shape('text', { x: left, y: 228, fill: 'var(--text-muted)', 'font-size': 11 }, points[0]!.label);
      if (points.length > 1)
        shape(
          'text',
          { x: right, y: 228, 'text-anchor': 'end', fill: 'var(--text-muted)', 'font-size': 11 },
          points.at(-1)!.label,
        );
    }
    section.append(svg);
    void xMax;
    return section;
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
    const singleLabel = opts.mode === 'review' ? t('牌组') : t('目录');
    const fallbackId = opts.folderId ?? opts.items[0]?.id;
    const scopeGroup = `stats-scope-${opts.mode}-${this.sequence}`;
    const spanGroup = `stats-span-${opts.mode}-${this.sequence}`;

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

    const select = document.createElement('select');
    select.className = 'stats-deck-select';
    select.append(new Option(opts.mode === 'review' ? t('全部牌组') : t('全部目录'), ''));
    for (const item of opts.items) select.append(new Option(item.path, item.id));
    select.value = opts.folderId ?? '';

    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'stats-search-input';
    search.value = opts.query;
    search.placeholder = t('筛选语法，如 tag:xxx（回车应用）');

    const emit = (folderId: string | undefined, span: 'year' | 'all', query: string) =>
      opts.onChange({ folderId, span, query });
    const singleRadio = mkRadio(scopeGroup, singleLabel, Boolean(opts.folderId), !fallbackId, () => {
      if (fallbackId) emit(fallbackId, opts.span, search.value.trim());
    });
    const allRadio = mkRadio(scopeGroup, t('全部'), !opts.folderId, false, () => {
      emit(undefined, opts.span, search.value.trim());
    });
    select.onchange = () => emit(select.value || undefined, opts.span, search.value.trim());
    search.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        emit(select.value || undefined, opts.span, search.value.trim());
      }
    });
    search.addEventListener('search', () => {
      if (!search.value.trim() && opts.query) emit(select.value || undefined, opts.span, '');
    });

    row1.append(singleRadio, allRadio, select, search);

    const row2 = el('div', '', 'stats-scope-row');
    row2.append(
      mkRadio(spanGroup, t('近一年'), opts.span === 'year', false, () =>
        emit(select.value || undefined, 'year', search.value.trim()),
      ),
      mkRadio(spanGroup, t('全部'), opts.span === 'all', false, () =>
        emit(select.value || undefined, 'all', search.value.trim()),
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
  async openCard(id: string, horizon = 180, refresh = false) {
    this.historyCleanup?.();
    this.historyCleanup = null;
    const sequence = ++this.sequence,
      data = await this.request('cardInfo', { id, horizon, offset: 0 });
    if (sequence !== this.sequence || (refresh && !this.dialog.open)) return;
    this.begin(t('卡片信息 · {0}', data.title));
    this.activeCard = { id, horizon };
    this.content.append(el('p', data.path, 'preference-hint'));
    const memory = this.memoryTree?.(id);
    if (!memory && data.kind === 'cloze' && data.prerequisites)
      this.content.append(
        prerequisiteSection(id, data.prerequisites, {
          change: async input => {
            const result = await this.studyRequest('setPrerequisite', input);
            this.prerequisiteChanged(input);
            return result;
          },
        }),
      );
    const state = data.state;
    const seconds = (value: any) =>
      value === null || value === undefined
        ? '—'
        : Number(value) >= 3600
          ? t('{0} 小时', number(Number(value) / 3600))
          : t('{0} 分', number(Number(value) / 60));
    const status = (data.tags || []).includes('buried')
      ? t('已搁置')
      : data.reviewEnabled
        ? t('FSRS 复习')
        : data.pushEnabled
          ? (data.reviewCount ?? 0) > 0
            ? t('待办暂停')
            : t('待办中')
          : t('已完成');
    const tagText =
      data.tags
        .map((tag: string) => (tag === 'leech' && data.leechCount ? tag + '(' + data.leechCount + ')' : tagLabel(tag)))
        .join('，') || t('无');
    const pushDays =
      data.pushIntervalMs === null || data.pushIntervalMs === undefined
        ? '—'
        : number(Number(data.pushIntervalMs) / 86400000);

    const section = (key: string, title: string) => {
      const wrapper = document.createElement(this.embedded ? 'details' : 'section');
      wrapper.className = 'card-info-section';
      wrapper.dataset.section = key;
      const heading = el('h4', title);
      if (wrapper instanceof HTMLDetailsElement) {
        wrapper.open = this.sectionOpen.get(key) ?? !memory;
        const summary = document.createElement('summary');
        summary.append(heading);
        wrapper.append(summary);
        wrapper.ontoggle = () => this.sectionOpen.set(key, wrapper.open);
      } else wrapper.append(heading);
      const body = el('div', '', 'card-info-section-body');
      wrapper.append(body);
      this.content.append(wrapper);
      return body;
    };
    const group = (key: string, title: string, rows: Array<[string, string]>) => {
      const body = section(key, title);
      const grid = el('div', '', 'statistics-metrics');
      for (const [label, value] of rows) this.metric(grid, label, value);
      body.append(grid);
    };
    if (memory) section('memory-tree', t('关联树')).append(memory);
    group('reading', t('待办'), [
      [t('当前状态'), status],
      [t('待办优先级'), data.priority === null || data.priority === undefined ? t('继承') : String(data.priority)],
      [t('下次推送'), date(data.pushDueAt)],
      [t('推送间隔（天）'), pushDays],
      [t('已推送次数'), data.pushReps === null || data.pushReps === undefined ? '—' : String(data.pushReps)],
      [t('上次阅读'), date(data.pushLastReadAt)],
    ]);
    group('memory', t('记忆'), [
      [t('FSRS 模型'), data.settings.fsrsVersion],
      [t('已学次数'), String(state?.reps ?? 0)],
      [t('复习次数'), String(data.reviewCount ?? 0)],
      [t('遗忘次数'), String(state?.lapses ?? 0)],
      [t('稳定性（天）'), number(state?.stability)],
      [t('难度（1–10）'), number(state?.difficulty)],
      [t('当前可回忆率'), data.retrievability === null ? '—' : number(data.retrievability * 100) + '%'],
      [t('目标记忆率'), number(data.settings.desiredRetention * 100) + '%'],
      [t('最终排程间隔（天）'), number(data.intervalDays)],
      [t('FSRS 原始间隔（天）'), data.intervalDays === null ? '—' : number(state?.scheduledDays)],
      [t('距今距上次复习（天）'), data.elapsedDays === null ? '—' : number(data.elapsedDays)],
      [t('下次复习'), date(data.dueAt)],
      [t('上次复习'), date(state?.lastReviewAt)],
      [t('首次复习'), date(data.firstReviewAt)],
      [t('最近复习'), date(data.latestReviewAt)],
      [t('总用时'), seconds(data.totalSeconds)],
      [t('平均用时'), seconds(data.averageSeconds)],
    ]);
    group('card', t('卡片'), [
      [t('卡片编号'), data.id],
      [t('标签'), tagText],
      [t('创建时间'), date(data.createdAt)],
      [t('修改时间'), date(data.updatedAt)],
    ]);

    const typeLabel = (type: any) =>
      type === 0 ? t('新卡') : type === 1 ? t('学习') : type === 2 ? t('复习') : type === 3 ? t('重新学习') : '—';
    const typeClass = (type: any) =>
      type === 3 ? 'is-relearn' : type === 1 ? 'is-learn' : type === 2 ? 'is-review' : 'is-new';
    const difficultyPercent = (value: any) =>
      value === null || value === undefined ? '—' : number(((Number(value) - 1) / 9) * 100) + '%';
    const intervalText = (days: any) => {
      if (days === null || days === undefined) return '—';
      const value = Number(days);
      return value >= 1 ? t('{0} 天', number(value)) : t('{0} 分', number(value * 24 * 60));
    };

    const historySection = section('history', t('复习记录'));
    const scroll = el('div', '', 'statistics-history'),
      table = document.createElement('table'),
      head = document.createElement('thead'),
      tr = document.createElement('tr');
    for (const name of [t('日期'), t('类型'), t('评价'), t('间隔'), 'D', t('用时'), t('状态')])
      tr.append(el('th', name));
    head.append(tr);
    table.append(head);
    const tbody = document.createElement('tbody');
    const appendHistory = (rows: typeof data.history) => {
      for (const row of rows) {
        const tr = document.createElement('tr');
        tr.append(el('td', date(row.at)));
        const typeCell = el('td', ''),
          badge = document.createElement('span');

        if (row.kind === 'event') {
          badge.className = 'card-type is-event';
          badge.textContent = row.label || t('排程变更');
        } else {
          badge.className = 'card-type ' + typeClass(row.type);
          badge.textContent = typeLabel(row.type);
        }
        typeCell.append(badge);
        tr.append(typeCell);
        tr.append(el('td', row.kind === 'event' ? '—' : ['', '1', '2', '3', '4'][row.rating] || '—'));
        tr.append(el('td', intervalText(row.intervalDays)));
        tr.append(el('td', difficultyPercent(row.difficulty)));
        tr.append(el('td', row.seconds === null ? '—' : t('{0} 秒', number(row.seconds))));
        tr.append(el('td', row.undone ? t('已撤销') : ''));
        tbody.append(tr);
      }
    };
    appendHistory(data.history);
    table.append(tbody);
    scroll.append(table);
    historySection.append(scroll);
    const sentinel = el('div', '', 'card-history-sentinel');
    historySection.append(sentinel);
    const curveSection = section('curve', t('遗忘曲线'));

    let curveDays = 30;
    const ranges = el('div', '', 'chart-range');
    curveSection.append(ranges);
    const chartHost = el('div', '', '');
    curveSection.append(chartHost);
    curveSection.append(
      el('p', t('按每次复习时的稳定性推算遗忘曲线；绿色=复习时仍高于目标记忆率，蓝色=已低于目标。'), 'preference-hint'),
    );

    const drawCurve = () => {
      ranges.replaceChildren();
      for (const pair of [
        [t('首周'), 7],
        [t('首月'), 30],
        [t('首年'), 365],
      ] as const) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = pair[0];
        button.className = curveDays === pair[1] ? 'is-active' : '';
        button.onclick = () => {
          curveDays = pair[1];
          drawCurve();
        };
        ranges.append(button);
      }
      chartHost.replaceChildren();
      const now = Date.now(),
        rangeStart = now - curveDays * 86400000;
      const rows = [...data.history].filter((row: any) => !row.undone).sort((a: any, b: any) => a.at - b.at);
      const segments: Array<{ points: Array<{ x: number; y: number }>; good: boolean }> = [];
      for (let index = 0; index < rows.length; index += 1) {
        const row = rows[index] as any,
          stability = Number(row.stability || 0);
        if (!stability) continue;
        const from = Number(row.at);
        const to = Number(
          rows[index + 1]
            ? rows[index + 1].at
            : Math.min(now, from + Math.max(1, Number(row.intervalDays || 1)) * 86400000),
        );
        if (to <= rangeStart || from >= now) continue;
        const points: Array<{ x: number; y: number }> = [];
        for (let step = 0; step <= 24; step += 1) {
          const at = from + ((to - from) * step) / 24,
            days = (at - from) / 86400000;
          const probability = Math.pow(1 + ((19 / 81) * days) / stability, -0.5);
          points.push({ x: at, y: Math.max(0, Math.min(1, probability)) * 100 });
        }
        const last = points[points.length - 1]!;
        segments.push({ points, good: last.y >= data.settings.desiredRetention * 100 });
      }
      if (!segments.length) {
        chartHost.append(el('p', t('这张卡还没有可绘制的复习区间（需要至少一次带稳定性的复习）。'), 'preference-hint'));
        return;
      }
      const W = 900,
        H = 300,
        PAD = 46;
      const allY = segments.reduce(
        (list: number[], segment) => list.concat(segment.points.map((point: any) => point.y)),
        [] as number[],
      );
      const minY = Math.min(75, Math.floor(Math.min.apply(null, allY)));
      const sx = (time: number) => PAD + ((time - rangeStart) / (now - rangeStart)) * (W - PAD * 1.2);
      const sy = (value: number) => H - PAD - ((value - minY) / (100 - minY)) * (H - PAD * 1.8);
      const ns = 'http://www.w3.org/2000/svg',
        svg = document.createElementNS(ns, 'svg');
      svg.setAttribute('viewBox', '0 0 ' + W + ' ' + H);
      svg.setAttribute('class', 'forgetting-curve');
      svg.setAttribute('role', 'img');
      svg.setAttribute('aria-label', t('遗忘曲线'));
      const makePath = (color: string, width: number, dash?: string) => {
        const element = document.createElementNS(ns, 'path');
        element.setAttribute('fill', 'none');
        element.setAttribute('stroke', color);
        element.setAttribute('stroke-width', String(width));
        if (dash) element.setAttribute('stroke-dasharray', dash);
        return element;
      };
      const target = makePath('var(--text-faint)', 1, '5 5');
      target.setAttribute(
        'd',
        'M' +
          PAD +
          ',' +
          sy(data.settings.desiredRetention * 100) +
          ' L' +
          (W - PAD * 0.2) +
          ',' +
          sy(data.settings.desiredRetention * 100),
      );
      svg.append(target);
      for (const segment of segments) {
        const line = makePath(segment.good ? '#4f9f74' : '#5b8ec9', 1.8);
        line.setAttribute(
          'd',
          segment.points
            .map((point, index) => (index ? 'L' : 'M') + sx(point.x).toFixed(1) + ',' + sy(point.y).toFixed(1))
            .join(' '),
        );
        svg.append(line);
      }
      for (const value of [80, 85, 90, 95, 100]) {
        if (value < minY) continue;
        const text = document.createElementNS(ns, 'text');
        text.setAttribute('x', '4');
        text.setAttribute('y', String(sy(value) + 4));
        text.setAttribute('fill', 'var(--text-faint)');
        text.setAttribute('font-size', '11');
        text.textContent = String(value);
        svg.append(text);
      }
      chartHost.append(svg);
    };
    drawCurve();

    const forecastSection = section('forecast', t('未来预测'));
    const toolbar = el('div', '', 'statistics-toolbar'),
      label = el('label', t('预测时间范围：')),
      select = document.createElement('select');
    for (const days of [30, 90, 180, 365, 1825, 3650]) select.append(new Option(t('{0} 天', days), String(days)));
    select.value = String(horizon);
    select.onchange = () => void this.openCard(id, Number(select.value));
    label.append(select);
    toolbar.append(label);
    forecastSection.append(toolbar);
    forecastSection.append(
      this.chart(
        t('记忆曲线预测'),
        data.curve.map((p: any) => ({ x: p.days, y: p.probability * 100, label: t('{0} 天后', number(p.days)) })),
        'line',
        100,
        data.settings.desiredRetention * 100,
      ),
    );
    forecastSection.append(
      el(
        'p',
        data.curve.length
          ? t('按当前牌组参数预测，假设期间不再复习；虚线为目标记忆率。')
          : t('尚无已学习的记忆状态，完成复习后显示预测。'),
        'preference-hint',
      ),
    );

    const root = this.embedded ?? this.content;
    let loaded = data.history.length,
      total = data.total,
      loading = false;
    const observer = new IntersectionObserver(() => void loadMore(), { root, rootMargin: '160px' });
    const loadMore = async () => {
      if (loading || loaded >= total || sequence !== this.sequence || !sentinel.isConnected) return;
      const bounds = root.getBoundingClientRect(),
        position = sentinel.getBoundingClientRect();
      if (!sentinel.getClientRects().length || position.top > bounds.bottom + 160 || position.bottom < bounds.top)
        return;
      loading = true;
      try {
        const next = await this.request('cardInfo', { id, horizon, offset: loaded });
        if (sequence !== this.sequence) return;
        total = next.total;
        if (!next.history.length) {
          observer.disconnect();
          return;
        }
        appendHistory(next.history);
        data.history.push(...next.history);
        loaded += next.history.length;
        drawCurve();
        observer.unobserve(sentinel);
        if (loaded < total) observer.observe(sentinel);
      } catch (error) {
        console.error(error);
      } finally {
        loading = false;
      }
    };
    const onScroll = () => void loadMore();
    root.addEventListener('scroll', onScroll, { passive: true });
    this.historyCleanup = () => {
      observer.disconnect();
      root.removeEventListener('scroll', onScroll);
    };
    if (loaded < total) observer.observe(sentinel);
  }
  async openOverview(folderId?: string, days = 30, options?: { span?: 'year' | 'all'; query?: string }) {
    const span = options?.span === 'all' ? 'all' : 'year';
    const query = options?.query ?? '';
    const sequence = ++this.sequence,
      data = await this.request('statistics', { folderId, days, span, query });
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
    );

    this.content.append(
      renderTodayCard(data.todayDetail),
      renderFutureDueCard(data.futureDue),
      renderCalendarCard(data.calendar || {}, t('次复习')),
      renderReviewsCard(data.reviews, span),
      renderCardCountsCard(data.cardCounts),
      renderIntervalDistributionCard(data.intervals, t('复习间隔'), t('复习卡片再次出现前的间隔。'), t('间隔中位数')),
      renderIntervalDistributionCard(
        data.stability,
        t('卡片记忆稳定期'),
        t('记忆可提取性下降至 90% 的时间间隔。'),
        t('记忆稳定期中位数'),
      ),
      renderDifficultyCard(data.difficulty),
      renderRetrievabilityCard(data.retrievability),
      renderTrueRetentionCard(data.trueRetention, span),
      renderHourlyCard(data.hourlyBreakdown, span),
      renderAnswerButtonsCard(data.answerButtons, span),
      renderAddedCard(data.addedDays, span),
    );
  }

  async openReading(folderId?: string, days = 30, options?: { span?: 'year' | 'all'; query?: string }) {
    const span = options?.span === 'all' ? 'all' : 'year';
    const query = options?.query ?? '';
    const sequence = ++this.sequence,
      data = await this.request('readingStatistics', { folderId, days, span, query });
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
    );

    this.content.append(renderReadingTodayCard(data.todayDetail), renderCalendarCard(data.calendar || {}, t('次待办')));

    const metrics = el('div', '', 'statistics-metrics'),
      summary = data.summary || {};
    for (const [key, label] of [
      ['total', t('主题与提取')],
      ['topics', t('主题')],
      ['materials', t('提取')],
      ['pushing', t('待办中')],
      ['stopped', t('已停用待办')],
      ['completed', t('已完成')],
      ['eligible', t('符合待办条件')],
      ['dueToday', t('今天到期（含逾期）')],
      ['availableToday', t('今日待办可出')],
    ])
      this.metric(metrics, label, summary[key]);
    const actions = Number(data.actions?.reduce?.((sum: number, row: any) => sum + Number(row.count || 0), 0) || 0);
    this.metric(metrics, t('期间阅读动作'), actions);
    this.metric(
      metrics,
      t('读完 / 稍后 / 完成'),
      (data.read ?? 0) + ' / ' + (data.later ?? 0) + ' / ' + (data.done ?? 0),
    );
    this.metric(metrics, t('阅读天数'), (data.studiedDays ?? 0) + ' / ' + days);
    this.metric(
      metrics,
      t('平均（只计阅读天）'),
      data.studiedDays ? t('{0} 次/天', number(actions / data.studiedDays)) : '—',
    );
    this.content.append(metrics);
    const forecast = (data.forecast || []) as Array<{ day: string; count: number }>;
    const forecastByDay = new Map(forecast.map(row => [row.day, row.count]));
    const value = (offset: number) => Number(forecastByDay.get(dayKey(offset)) || 0);
    const total = (forecast || []).reduce((sum: number, row: any) => sum + Number(row.count || 0), 0);
    const forecastMetrics = el('div', '', 'statistics-metrics');
    this.metric(forecastMetrics, t('未来到期待办'), total);
    this.metric(forecastMetrics, t('今天（含逾期）'), value(0));
    this.metric(forecastMetrics, t('明天到期'), value(1));
    this.content.append(el('h4', t('到期预测')), forecastMetrics);
    const rows = Array.from({ length: 30 }, (_, index) => ({ x: index, y: value(index), label: dayKey(index) }));
    this.content.append(this.chart(t('将来要到期的待办（30 天）'), rows, 'bars', undefined, undefined, '#6fd3c7'));
    const daily = (data.daily || []) as Array<{ day: string; actions: number; reads: number }>;
    const actionsByDay = new Map(daily.map(row => [row.day, row.actions]));
    const actionValue = (offset: number) => Number(actionsByDay.get(dayKey(offset)) || 0);
    const actionRows = Array.from({ length: days }, (_, index) => ({
      x: index,
      y: actionValue(index - (days - 1)),
      label: dayKey(index - (days - 1)),
    }));
    this.content.append(
      this.chart(t('每日阅读动作（{0} 天）', days), actionRows, 'bars', undefined, undefined, '#7fb2ff'),
    );
    this.content.append(
      el('p', t('待办统计只统计主题/提取的阅读动作与到期数；检测卡属于复习统计。'), 'preference-hint'),
    );
  }
}
