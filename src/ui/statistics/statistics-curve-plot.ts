/** 按评价时刻分段。只有前一段恰好结束在下一次有效评价时才画回升线。 */
import { t, getLocale } from '../../core/i18n';
import type { CardCurvePoint, CardInfoPayload } from '../../core/model';
import { el, fmtNum, hideStatsTooltip, onStatsLeave, showStatsTooltip, svgEl } from './statistics-svg';

const day = 86400000;
let gradientSeq = 0;
type Options = {
  rows: CardCurvePoint[];
  start: number;
  end: number;
  target: number;
  now: number;
  prediction: CardInfoPayload['curve'];
  stability: number | null;
  last: number | null;
  demo?: boolean;
};
function duration(days: number) {
  return days >= 1
    ? t('{0} 天', fmtNum(days, 2))
    : days >= 1 / 24
      ? t('{0} 小时', fmtNum(days * 24, 2))
      : t('{0} 分钟', fmtNum(days * 1440, 2));
}
export function plot(chart: HTMLElement, opts: Options) {
  const { rows, start, end, target, now, prediction, demo } = opts;
  const names = { replay: t('当前参数回放'), snapshot: t('历史快照'), gap: t('缺口断点'), excluded: t('不参与回放') };
  const date = (at: number) => (demo ? t('第 {0} 天', fmtNum(at / day, 2)) : new Date(at).toLocaleDateString());
  const frame = el('div', '', 'stats-curve-frame');
  const svg = svgEl('svg', {
    viewBox: '0 0 900 285',
    class: 'forgetting-curve',
    role: 'img',
    'aria-label': demo ? t('复习算法演示') : t('遗忘曲线'),
  });
  const x = (at: number) => ((at - start) / Math.max(1, end - start)) * 840;
  let floor = Math.min(0.95, target, ...prediction.map(p => p.probability));
  for (const row of rows) for (const p of row.probabilities) floor = Math.min(floor, p);
  floor = Math.max(0, 1 - 1.2 * (1 - floor));
  const y = (p: number) => 230 - ((p - floor) / (1 - floor)) * 210;
  const label = { fill: 'var(--text-muted)', 'font-size': 14 };
  const tick = 1 - floor > 0.55 ? 10 : 1 - floor > 0.22 ? 5 : 1 - floor > 0.11 ? 2 : 1;
  const axis = { stroke: 'var(--border)', 'stroke-width': 1 };
  svg.append(svgEl('path', { ...axis, d: 'M46 20 V230 H886', fill: 'none' }));
  for (let percent = 100; percent >= floor * 100; percent -= tick) {
    const py = y(percent / 100);
    svg.append(
      svgEl('line', { ...axis, x1: 40, x2: 46, y1: py, y2: py }),
      svgEl('text', { ...label, x: 35, y: py + 4, 'text-anchor': 'end' }, String(percent)),
    );
  }
  function mark(at: number, text: string, anchor = 'middle') {
    const pos = 46 + x(at);
    svg.append(
      svgEl('line', { ...axis, x1: pos, x2: pos, y1: 230, y2: 236 }),
      svgEl('text', { ...label, x: pos, y: 256, 'text-anchor': anchor }, text),
    );
  }
  const span = (end - start) / day;
  if (!demo && span >= 55 && span <= 730) {
    const first = new Date(start);
    first.setDate(1);
    first.setHours(0, 0, 0, 0);
    const stride = Math.ceil(span / 185);
    const format = new Intl.DateTimeFormat(
      getLocale(),
      span > 330 ? { month: 'short', year: '2-digit' } : { month: 'long' },
    );
    for (; first.getTime() < end; first.setMonth(first.getMonth() + stride)) {
      if (x(first.getTime()) >= 20 && x(first.getTime()) <= 806) mark(first.getTime(), format.format(first));
    }
  } else {
    for (let i = 0; i <= 4; i++) {
      const at = start + ((end - start) * i) / 4;
      mark(
        at,
        !demo && span < 2 ? new Date(at).toLocaleTimeString() : date(at),
        i === 0 ? 'start' : i === 4 ? 'end' : 'middle',
      );
    }
  }
  const area = svgEl('svg', { x: 46, width: 840, height: 245, overflow: 'hidden' });
  const id = 'curve-' + ++gradientSeq;
  const gradient = svgEl('linearGradient', { id, gradientUnits: 'userSpaceOnUse', x1: 0, x2: 0, y1: 20, y2: y(0) });
  gradient.append(
    svgEl('stop', { offset: 0, 'stop-color': 'var(--curve-high)' }),
    svgEl('stop', { offset: 1 - target, 'stop-color': 'var(--curve-mid)' }),
    svgEl('stop', { offset: 1, 'stop-color': 'var(--curve-gap)' }),
  );
  const stroke = 'url(#' + id + ')';
  area.append(
    gradient,
    svgEl('line', {
      x1: 0,
      x2: 840,
      y1: y(target),
      y2: y(target),
      stroke: 'var(--curve-mid)',
      'stroke-dasharray': '6 5',
    }),
  );
  const seen = new Set<string>();
  const sources = new Set<CardCurvePoint['source']>();
  let sampled = false;
  let previous: CardCurvePoint | undefined;
  const valid: CardCurvePoint[] = [];
  for (let j = rows.length - 1; j >= 0; j--) {
    const row = rows[j];
    const at = x(row.at),
      ps = row.probabilities;
    sources.add(row.source);
    const key = [Math.floor(at), row.source, ps.at(-1)! >= target].join('/');
    if (rows.length > 8192 && x(row.until) - at < 1 && seen.has(key)) {
      sampled = true;
      previous = undefined;
      continue;
    }
    seen.add(key);
    const group = svgEl('g', { 'data-id': row.id, 'data-source': row.source });
    if (ps.length > 1 && (row.source === 'replay' || row.source === 'snapshot')) {
      const points = ps.map(
        (p, i) => x(row.at + ((row.until - row.at) * i) / (ps.length - 1)).toFixed(2) + ',' + y(p).toFixed(2),
      );
      if (previous?.until === row.at && previous.at < row.at) {
        const before = previous.probabilities.at(-1)!;
        if (before < ps[0]) {
          group.append(
            svgEl('line', {
              x1: at,
              x2: at,
              y1: y(before),
              y2: y(ps[0]),
              stroke,
              'stroke-width': 1.8,
              'data-phase': 'review',
            }),
          );
        }
      }
      group.append(
        svgEl('path', {
          d: 'M' + points.join(' L'),
          fill: 'none',
          stroke,
          'stroke-width': 2,
          'stroke-linejoin': 'round',
        }),
      );
      previous = row;
      valid.push(row);
    } else {
      if (row.source !== 'excluded') previous = undefined;
      group.append(
        svgEl('line', {
          x1: at,
          x2: at,
          y1: 222,
          y2: 234,
          stroke: row.source === 'gap' ? 'var(--curve-gap)' : 'var(--text-muted)',
          'stroke-width': 2,
        }),
      );
    }
    area.append(group);
  }
  if (prediction.length) {
    const d = prediction.map(p => x(now + p.days * day) + ',' + y(p.probability));
    area.append(
      svgEl('path', {
        d: 'M' + d.join(' L'),
        fill: 'none',
        stroke,
        'stroke-width': 2,
        'stroke-dasharray': '6 3',
        'data-phase': 'forecast',
      }),
      svgEl('circle', {
        cx: x(now),
        cy: y(prediction[0].probability),
        r: 2.8,
        fill: stroke,
        'data-phase': 'current',
        'data-at': now,
      }),
    );
  }
  const hair = svgEl('line', { class: 'curve-crosshair', y1: 15, y2: 232, visibility: 'hidden' });
  const hit = svgEl('rect', { width: 840, height: 245, fill: 'transparent' });
  const hide = () => {
    hair.setAttribute('visibility', 'hidden');
    hideStatsTooltip();
  };
  const inspect = (ev: MouseEvent) => {
    const rect = hit.getBoundingClientRect();
    const fraction = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const at = start + fraction * (end - start);
    const future = at >= now && prediction.length > 0;
    const row = valid.find(r => r.at <= at && at < r.until);
    const title = demo ? date(at) : new Date(at).toLocaleString();
    const lines = [title];
    if (future || row) {
      let probability: number;
      if (future) {
        const days = (at - now) / day;
        const right = prediction.findIndex(pt => pt.days >= days);
        const b = prediction[right < 0 ? prediction.length - 1 : right],
          a = prediction[Math.max(0, (right < 0 ? prediction.length - 1 : right) - 1)];
        probability = a.probability + ((b.probability - a.probability) * (days - a.days)) / (b.days - a.days || 1);
      } else {
        const ps = row!.probabilities;
        const index = Math.min(ps.length - 1, ((at - row!.at) / (row!.until - row!.at || 1)) * (ps.length - 1));
        const i = Math.floor(index);
        probability = ps[i] + ((ps[i + 1] ?? ps[i]) - ps[i]) * (index - i);
      }
      const last = future ? opts.last : row!.at;
      const stability = future ? opts.stability : row!.stability;
      lines.push(demo ? t('模拟复习') : future ? t('假设不再复习，按当前牌组参数预测。') : names[row!.source]);
      if (last != null && Number.isFinite(last)) lines.push(t('距上次复习 {0}', duration((at - last) / day)));
      lines.push(t('记忆可提取性 {0}%', fmtNum(probability * 100, 2)));
      if (stability != null) lines.push(t('记忆稳定期 {0}', duration(stability)));
    } else lines.push(t('缺口断点'));
    if (Math.abs(((ev.clientY - rect.top) * 245) / rect.height - y(target)) <= 10)
      lines.push(t('目标记忆率 {0}%', fmtNum(target * 100, 1)));
    hair.setAttribute('visibility', 'visible');
    hair.setAttribute('x1', String(x(at)));
    hair.setAttribute('x2', String(x(at)));
    showStatsTooltip(ev, lines, frame);
  };
  hit.addEventListener('mousemove', inspect);
  hit.addEventListener('click', inspect);
  onStatsLeave(hit, hide);
  area.append(hair, hit);
  svg.append(area);
  frame.append(svg);
  chart.append(frame);
  const hint = (text: string) => chart.append(el('p', text, 'preference-hint'));
  if (!demo && sources.size) hint([...sources].map(source => names[source]).join(' · '));
  if (prediction.length) hint(t('曲线虚线段表示假设不再复习时的预测。'));
  if (sampled) hint(t('历史评价已抽样绘制，图形为近似结果。'));
  hint(t('竖线为复习回升，水平虚线为目标记忆率 {0}%。', fmtNum(target * 100, 1)));
}
