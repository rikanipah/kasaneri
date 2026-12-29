/** 简易柱状/折线统计图渲染器（供待办统计与卡片详情复用）。 */
import { t } from '../../core/i18n';

const el = (tag: string, text = '', className = '') => {
  const node = document.createElement(tag);
  node.textContent = text;
  node.className = className;
  if (tag === 'button' || tag === 'summary') node.tabIndex = -1;
  return node;
};

const formatNum = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(3)).toString() : '—';

export function renderSimpleChart(
  title: string,
  points: Array<{ x: number; y: number; label: string }>,
  mode: 'line' | 'bars',
  maxY?: number,
  threshold?: number,
  color = 'var(--text-accent)',
): HTMLElement {
  const section = el('section', '', 'statistics-chart');
  section.append(el('h4', title));
  if (!points.length) {
    section.append(el('p', t('暂无数据'), 'preference-hint'));
    return section;
  }
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  const width = 800;
  const height = 240;
  const left = 58;
  const right = 780;
  const top = 12;
  const bottom = 206;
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
  const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(1, rawMax))));
  const normalized = rawMax / magnitude;
  const step = (normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10) * magnitude;
  const max = Math.max(step, Math.ceil(rawMax / step) * step);
  const band = (right - left) / Math.max(1, points.length);
  const x = (index: number) => left + band * (index + 0.5);
  const y = (v: number) => bottom - (v / max) * (bottom - top);
  for (let i = 0; i <= 4; i++) {
    const value = (max * i) / 4;
    shape('line', { x1: left, x2: right, y1: y(value), y2: y(value), stroke: 'var(--border)', 'stroke-width': 1 });
    shape(
      'text',
      { x: left - 8, y: y(value) + 4, 'text-anchor': 'end', fill: 'var(--text-muted)', 'font-size': 11 },
      formatNum(value),
    );
  }
  if (threshold !== undefined) {
    shape('line', {
      x1: left,
      x2: right,
      y1: y(threshold),
      y2: y(threshold),
      stroke: '#d5b56b',
      'stroke-dasharray': '5 4',
    });
  }
  if (mode === 'line') {
    shape('path', {
      d: points.map((point, index) => (index ? 'L' : 'M') + x(index) + ',' + y(point.y)).join(' '),
      stroke: color,
      'stroke-width': 2,
      fill: 'none',
    });
  }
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
            'fill-opacity': 0.88,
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
  const showPoint = (event: MouseEvent) => {
    const rect = svg.getBoundingClientRect();
    const scale = width / rect.width;
    const svgX = (event.clientX - rect.left) * scale;
    const index = Math.max(0, Math.min(points.length - 1, Math.floor((svgX - left) / band)));
    if (index !== activeIndex) {
      pointElements[activeIndex]?.setAttribute('fill-opacity', mode === 'bars' ? '0.88' : '1');
      pointElements[index].setAttribute('fill-opacity', '0.92');
      activeIndex = index;
      const point = points[index]!;
      tooltip.hidden = false;
      tooltip.textContent = point.label + '：' + formatNum(point.y);
    }
    const bounds = section.getBoundingClientRect();
    const localX = event.clientX - bounds.left;
    const localY = event.clientY - bounds.top;
    tooltip.style.left =
      Math.min(Math.max(8, localX + 12), Math.max(8, section.clientWidth - tooltip.offsetWidth - 8)) + 'px';
    tooltip.style.top = Math.max(8, localY - 34) + 'px';
  };
  overlay.addEventListener('mousemove', showPoint);
  overlay.addEventListener('click', showPoint);
  overlay.addEventListener('mouseleave', () => {
    pointElements[activeIndex]?.setAttribute('fill-opacity', mode === 'bars' ? '0.88' : '1');
    activeIndex = -1;
    tooltip.hidden = true;
  });
  if (points.length) {
    shape('text', { x: left, y: 228, fill: 'var(--text-muted)', 'font-size': 11 }, points[0]!.label);
    if (points.length > 1) {
      shape(
        'text',
        { x: right, y: 228, 'text-anchor': 'end', fill: 'var(--text-muted)', 'font-size': 11 },
        points.at(-1)!.label,
      );
    }
  }
  section.append(svg);
  return section;
}
