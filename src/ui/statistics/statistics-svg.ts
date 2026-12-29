/** 对照 Anki 前端统计源码实现的原生 SVG 图表与交互组件。 */
import { t } from '../../core/i18n';

const NS = 'http://www.w3.org/2000/svg';

export interface GraphBounds {
  width: number;
  height: number;
  marginLeft: number;
  marginRight: number;
  marginTop: number;
  marginBottom: number;
}

export function defaultBounds(): GraphBounds {
  return { width: 600, height: 250, marginLeft: 66, marginRight: 66, marginTop: 18, marginBottom: 28 };
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  if (tag === 'button' || tag === 'summary') node.tabIndex = -1;
  return node;
}

export function svgEl(tag: string, attrs: Record<string, string | number>, text?: string): SVGElement {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 单例悬浮提示，跟随鼠标并自动避让视口边缘（对照 Anki Tooltip.svelte）。 */
let floatingTip: HTMLDivElement | null = null;
function ensureTooltip(host?: HTMLElement): HTMLDivElement {
  const parent = host?.closest('dialog') ?? document.body;
  if (!floatingTip || floatingTip.parentElement !== parent) {
    const first = !floatingTip;
    floatingTip?.remove();
    floatingTip = el('div', '', 'anki-stats-tooltip');
    parent.append(floatingTip);
    if (first && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', hideStatsTooltip, true);
      document.addEventListener('scroll', hideStatsTooltip, true);
    }
  }
  return floatingTip;
}

// Touch taps can emit a synthetic mouseleave immediately after click.
export function onStatsLeave(target: Element, hide = hideStatsTooltip) {
  if (typeof PointerEvent === 'undefined') target.addEventListener('mouseleave', hide);
  else
    target.addEventListener('pointerleave', event => {
      if ((event as PointerEvent).pointerType !== 'touch') hide();
    });
}

export function hideStatsTooltip() {
  if (floatingTip) floatingTip.classList.remove('is-visible');
}

export function showStatsTooltip(ev: MouseEvent, lines: string[], host?: HTMLElement) {
  const tip = ensureTooltip(host);
  tip.replaceChildren(...lines.map((line, idx) => el('div', line, idx === 0 ? 'is-title' : '')));
  tip.classList.add('is-visible');
  const w = tip.offsetWidth || 160;
  const h = tip.offsetHeight || 48;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const shiftLeft = Math.round(w * 1.15 * (ev.clientX / Math.max(1, vw)));
  const x = Math.max(8, Math.min(vw - w - 8, ev.clientX + 22 - shiftLeft));
  const y = ev.clientY + 24 + h > vh ? Math.max(8, ev.clientY - h - 14) : ev.clientY + 22;
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}

/** 颜色插值（对照 D3 interpolateGreens / interpolateBlues / interpolateRdYlGn）。 */
function lerpColor(stops: Array<[number, number, number]>, tVal: number): string {
  const clamped = Math.max(0, Math.min(1, tVal));
  const scaled = clamped * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const frac = scaled - idx;
  const a = stops[idx]!,
    b = stops[idx + 1]!;
  const r = Math.round(a[0] + (b[0] - a[0]) * frac);
  const g = Math.round(a[1] + (b[1] - a[1]) * frac);
  const bl = Math.round(a[2] + (b[2] - a[2]) * frac);
  return `rgb(${r},${g},${bl})`;
}

const GREENS: Array<[number, number, number]> = [
  [247, 252, 245],
  [229, 245, 224],
  [199, 233, 192],
  [161, 217, 155],
  [116, 196, 118],
  [65, 171, 93],
  [35, 139, 69],
  [0, 109, 44],
  [0, 68, 27],
];
const BLUES: Array<[number, number, number]> = [
  [247, 251, 255],
  [222, 235, 247],
  [198, 219, 239],
  [158, 202, 225],
  [107, 174, 214],
  [66, 146, 198],
  [33, 113, 181],
  [8, 81, 156],
  [8, 48, 107],
];
const RD_YL_GN: Array<[number, number, number]> = [
  [165, 0, 38],
  [215, 48, 39],
  [244, 109, 67],
  [253, 174, 97],
  [254, 224, 139],
  [217, 239, 139],
  [166, 217, 106],
  [102, 189, 99],
  [26, 152, 80],
  [0, 104, 55],
];

export const interpolateGreens = (v: number) => lerpColor(GREENS, v);
export const interpolateBlues = (v: number) => lerpColor(BLUES, v);
export const interpolateRdYlGn = (v: number) => lerpColor(RD_YL_GN, v);

/** 等价 D3 scaleLinear().nice().ticks()，产出干净整数刻度。 */
export function niceTicks(minVal: number, maxVal: number, count = 5): { min: number; max: number; ticks: number[] } {
  const span = Math.max(1e-9, maxVal - minVal);
  const rawStep = span / Math.max(1, count);
  const pow = Math.pow(10, Math.floor(Math.log10(rawStep)));
  const err = rawStep / pow;
  const step = (err >= 7.5 ? 10 : err >= 3.5 ? 5 : err >= 1.5 ? 2 : 1) * pow;
  const niceMin = Math.floor(minVal / step) * step;
  const niceMax = Math.max(niceMin + step, Math.ceil(maxVal / step) * step);
  const ticks: number[] = [];
  for (let v = niceMin; v <= niceMax + step * 1e-6; v += step) ticks.push(Number(v.toFixed(6)));
  return { min: niceMin, max: niceMax, ticks };
}

/** 等价 D3 curveBasis 的平滑三次 B 样条路径（用于累计面积与成功率曲线）。 */
function basisAreaPath(points: Array<[number, number]>, baselineY: number): string {
  if (!points.length) return '';
  if (points.length === 1) {
    const [x, y] = points[0]!;
    return `M${x.toFixed(1)},${baselineY.toFixed(1)}L${x.toFixed(1)},${y.toFixed(1)}L${x.toFixed(1)},${baselineY.toFixed(1)}Z`;
  }
  const cmds: string[] = [
    `M${points[0]![0].toFixed(1)},${baselineY.toFixed(1)}`,
    `L${points[0]![0].toFixed(1)},${points[0]![1].toFixed(1)}`,
  ];
  if (points.length === 2) {
    cmds.push(`L${points[1]![0].toFixed(1)},${points[1]![1].toFixed(1)}`);
  } else {
    const seg = (p0: [number, number], p1: [number, number], p2: [number, number]) => {
      const c1x = (2 * p0[0] + p1[0]) / 3,
        c1y = (2 * p0[1] + p1[1]) / 3;
      const c2x = (p0[0] + 2 * p1[0]) / 3,
        c2y = (p0[1] + 2 * p1[1]) / 3;
      const ex = (p0[0] + 4 * p1[0] + p2[0]) / 6,
        ey = (p0[1] + 4 * p1[1] + p2[1]) / 6;
      cmds.push(
        `C${c1x.toFixed(1)},${c1y.toFixed(1)},${c2x.toFixed(1)},${c2y.toFixed(1)},${ex.toFixed(1)},${ey.toFixed(1)}`,
      );
    };
    const [x0, y0] = points[0]!,
      [x1, y1] = points[1]!;
    cmds.push(`L${((5 * x0 + x1) / 6).toFixed(1)},${((5 * y0 + y1) / 6).toFixed(1)}`);
    for (let i = 2; i < points.length; i++) seg(points[i - 2]!, points[i - 1]!, points[i]!);
    const last = points[points.length - 1]!,
      prev = points[points.length - 2]!;
    seg(prev, last, last);
    cmds.push(`L${last[0].toFixed(1)},${last[1].toFixed(1)}`);
  }
  const endX = points[points.length - 1]![0];
  cmds.push(`L${endX.toFixed(1)},${baselineY.toFixed(1)}Z`);
  return cmds.join('');
}

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString();
}

export function fmtNum(n: number, digits = 1): string {
  if (!Number.isFinite(n)) return '—';
  return Number(n.toFixed(digits)).toLocaleString();
}

export function fmtDurationDays(days: number): string {
  if (!Number.isFinite(days) || days <= 0) return t('{0} 天', 0);
  if (days >= 365) return t('{0} 年', fmtNum(days / 365, 1));
  if (days >= 30) return t('{0} 个月', fmtNum(days / 30, 1));
  return t('{0} 天', fmtNum(days, 1));
}

export function fmtMinutes(ms: number): string {
  const mins = ms / 60000;
  if (mins >= 60) return t('{0} 小时', fmtNum(mins / 60, 1));
  return t('{0} 分钟', fmtNum(mins, 1));
}

export function makeCard(title: string, subtitle?: string): { card: HTMLElement; body: HTMLElement } {
  const card = el('section', '', 'stats-card');
  const head = el('div', '', 'stats-card-head');
  head.append(el('h3', title));
  card.append(head);
  if (subtitle) card.append(el('p', subtitle, 'stats-card-subtitle'));
  const body = el('div', '', 'stats-card-body');
  card.append(body);
  return { card, body };
}

let radioSeq = 0;
export function makeRadioGroup<T extends string>(
  options: Array<{ value: T; label: string }>,
  initial: T,
  onChange: (value: T) => void,
): HTMLElement {
  const groupName = `stats-radio-${++radioSeq}`;
  const bar = el('div', '', 'stats-input-box');
  for (const opt of options) {
    const label = el('label', '', 'stats-radio-label');
    const input = el('input');
    input.type = 'radio';
    input.name = groupName;
    input.value = opt.value;
    input.checked = opt.value === initial;
    input.onchange = () => {
      if (input.checked) onChange(opt.value);
    };
    label.append(input, document.createTextNode(opt.label));
    bar.append(label);
  }
  return bar;
}

export function makeCheckbox(
  labelText: string,
  checked: boolean,
  onChange: (checked: boolean) => void,
): HTMLLabelElement {
  const wrap = el('label', '', 'stats-radio-label');
  const input = el('input');
  input.type = 'checkbox';
  input.checked = checked;
  input.onchange = () => onChange(input.checked);
  wrap.append(input, document.createTextNode(labelText));
  return wrap;
}

export function renderSummaryTable(rows: Array<[string, string]>): HTMLElement {
  const table = el('table', '', 'stats-summary-table');
  const tbody = el('tbody');
  for (const [label, value] of rows) {
    const tr = el('tr');
    tr.append(el('td', label, 'is-label'), el('td', value, 'is-value'));
    tbody.append(tr);
  }
  table.append(tbody);
  return table;
}

export function percentileCutoff(bins: Record<string, number>, pct: number, descending = false): number {
  const entries = Object.entries(bins)
    .map(([k, v]) => [Number(k), Number(v)] as const)
    .filter(([k, v]) => Number.isFinite(k) && k >= 0 && Number.isFinite(v) && v > 0)
    .sort((a, b) => (descending ? b[0] - a[0] : a[0] - b[0]));
  if (!entries.length) return 0;
  const total = entries.reduce((s, [, v]) => s + v, 0);
  const target = total * pct;
  let acc = 0;
  for (const [k, v] of entries) {
    acc += v;
    if (acc >= target) return k;
  }
  return entries[entries.length - 1]![0];
}

export function drawAxes(
  svg: SVGElement,
  bounds: GraphBounds,
  yTicks: number[],
  yScale: (v: number) => number,
  xTicks: Array<{ x: number; label: string }>,
  rightAxis?: { ticks: number[]; scale: (v: number) => number; format: (v: number) => string },
) {
  const bottom = bounds.height - bounds.marginBottom;
  const left = bounds.marginLeft;
  const right = bounds.width - bounds.marginRight;
  const top = bounds.marginTop;

  const xGroup = svgEl('g', { class: 'anki-axis x-axis' });
  xGroup.append(svgEl('line', { class: 'domain', x1: left, x2: right, y1: bottom, y2: bottom }));
  for (const tick of xTicks) {
    const g = svgEl('g', { class: 'tick', transform: `translate(${tick.x.toFixed(1)},${bottom})` });
    g.append(svgEl('line', { y2: 5 }));
    g.append(svgEl('text', { y: 16, 'text-anchor': 'middle' }, tick.label));
    xGroup.append(g);
  }
  svg.append(xGroup);

  const yGroup = svgEl('g', { class: 'anki-axis y-axis' });
  yGroup.append(svgEl('line', { class: 'domain', x1: left, x2: left, y1: top, y2: bottom }));
  for (const v of yTicks) {
    const py = yScale(v);
    const g = svgEl('g', { class: 'tick', transform: `translate(${left},${py.toFixed(1)})` });
    g.append(svgEl('line', { x2: -5 }));
    g.append(svgEl('text', { x: -9, dy: '0.32em', 'text-anchor': 'end' }, fmtNum(v, v < 10 && v % 1 !== 0 ? 1 : 0)));
    yGroup.append(g);
  }
  svg.append(yGroup);

  if (rightAxis) {
    const rGroup = svgEl('g', { class: 'anki-axis y2-axis' });
    rGroup.append(svgEl('line', { class: 'domain', x1: right, x2: right, y1: top, y2: bottom }));
    for (const v of rightAxis.ticks) {
      const py = rightAxis.scale(v);
      const g = svgEl('g', { class: 'tick', transform: `translate(${right},${py.toFixed(1)})` });
      g.append(svgEl('line', { x2: 5 }));
      g.append(svgEl('text', { x: 9, dy: '0.32em', 'text-anchor': 'start' }, rightAxis.format(v)));
      rGroup.append(g);
    }
    svg.append(rGroup);
  }
}

export interface BarColumn {
  x0: number;
  x1: number;
  segments: Array<{ value: number; color: string }>;
  tooltip: (cumulative: number) => string[];
}

export function renderHistogramSvg(
  title: string,
  columns: BarColumn[],
  opts: {
    domainX: [number, number];
    cumulative?: boolean;
    xFormat?: (v: number) => string;
    rightPercentPoints?: Array<{ x: number; pct: number }>;
    explicitXTicks?: Array<{ x: number; label: string }>;
  },
): HTMLElement {
  const host = el('div', '', 'stats-svg-host');
  if (!columns.length) {
    host.append(el('p', t('暂无数据'), 'stats-empty-center'));
    return host;
  }
  const bounds = defaultBounds();
  const svg = svgEl('svg', {
    viewBox: `0 0 ${bounds.width} ${bounds.height}`,
    class: 'anki-graph-svg',
    role: 'img',
    'aria-label': title,
  });
  const left = bounds.marginLeft,
    right = bounds.width - bounds.marginRight;
  const top = bounds.marginTop,
    bottom = bounds.height - bounds.marginBottom;

  const [dMin, dMax] = opts.domainX;
  const spanX = Math.max(1e-6, dMax - dMin);
  const xScale = (v: number) => left + ((v - dMin) / spanX) * (right - left);

  const totals = columns.map(c => c.segments.reduce((s, seg) => s + seg.value, 0));
  const rawMaxY = Math.max(1, ...totals);
  const yInfo = niceTicks(0, rawMaxY, Number.isInteger(rawMaxY) ? Math.min(4, rawMaxY) : 4);
  const yScale = (v: number) => bottom - (v / yInfo.max) * (bottom - top);

  const cumValues: number[] = [];
  let run = 0;
  for (const v of totals) {
    run += v;
    cumValues.push(run);
  }
  const cumInfo = niceTicks(0, Math.max(1, run), Number.isInteger(run) ? Math.min(4, Math.max(1, run)) : 4);
  const yCumScale = (v: number) => bottom - (v / cumInfo.max) * (bottom - top);
  const yPctScale = (v: number) => bottom - (Math.max(0, Math.min(100, v)) / 100) * (bottom - top);

  const xTicks =
    opts.explicitXTicks ??
    niceTicks(dMin, dMax, 6)
      .ticks.filter(v => v >= dMin - 1e-6 && v <= dMax + 1e-6)
      .map(v => ({ x: xScale(v), label: opts.xFormat ? opts.xFormat(v) : fmtInt(v) }));

  const rightAxis = opts.cumulative
    ? { ticks: cumInfo.ticks, scale: yCumScale, format: (v: number) => fmtInt(v) }
    : opts.rightPercentPoints
      ? { ticks: [0, 20, 40, 60, 80, 100], scale: yPctScale, format: (v: number) => `${v}%` }
      : undefined;

  drawAxes(svg, bounds, yInfo.ticks, yScale, xTicks, rightAxis);

  if (opts.cumulative && columns.length) {
    const pts: Array<[number, number]> = [[xScale(columns[0]!.x0), yCumScale(0)]];
    columns.forEach((col, i) => pts.push([xScale(col.x1), yCumScale(cumValues[i]!)]));
    svg.append(svgEl('path', { class: 'cumulative-overlay', d: basisAreaPath(pts, bottom) }));
  } else if (opts.rightPercentPoints && opts.rightPercentPoints.length) {
    const runs: Array<Array<[number, number]>> = [];
    let current: Array<[number, number]> = [];
    for (const pt of opts.rightPercentPoints) {
      if (Number.isFinite(pt.pct)) {
        current.push([xScale(pt.x), yPctScale(pt.pct)]);
      } else if (current.length) {
        runs.push(current);
        current = [];
      }
    }
    if (current.length) runs.push(current);
    for (const segPts of runs) {
      svg.append(svgEl('path', { class: 'cumulative-overlay', d: basisAreaPath(segPts, bottom) }));
    }
  }

  const barsGroup = svgEl('g', { class: 'bars' });
  const hoverGroup = svgEl('g', { class: 'hover-columns' });
  const delegateEvents = typeof SVGElement !== 'undefined';

  columns.forEach((col, idx) => {
    const xStart = xScale(col.x0);
    const xEnd = xScale(col.x1);
    const colW = Math.max(1.2, xEnd - xStart - 1);
    let yCursor = bottom;
    for (const seg of col.segments) {
      if (seg.value <= 0) continue;
      const h = Math.max(0.8, (seg.value / yInfo.max) * (bottom - top));
      yCursor -= h;
      barsGroup.append(svgEl('rect', { x: xStart, y: yCursor, width: colW, height: h, rx: 1, fill: seg.color }));
    }
    const hoverRect = svgEl('rect', {
      x: xStart,
      y: top,
      width: xEnd - xStart,
      height: bottom - top,
      'data-col-idx': idx,
    });
    if (!delegateEvents) {
      const show = (ev: MouseEvent) => showStatsTooltip(ev, col.tooltip(cumValues[idx]!), host);
      hoverRect.addEventListener('mousemove', show);
      hoverRect.addEventListener('click', show);
      onStatsLeave(hoverRect);
    }
    hoverGroup.append(hoverRect);
  });

  if (delegateEvents) {
    const showDelegated = (ev: MouseEvent) => {
      const raw = (ev.target as Element | null)?.getAttribute?.('data-col-idx');
      if (raw == null) return;
      const idx = Number(raw);
      const col = columns[idx];
      if (col) showStatsTooltip(ev, col.tooltip(cumValues[idx]!), host);
    };
    hoverGroup.addEventListener('mousemove', showDelegated);
    hoverGroup.addEventListener('click', showDelegated);
    onStatsLeave(hoverGroup);
  }

  svg.append(barsGroup, hoverGroup);
  host.append(svg);
  return host;
}
