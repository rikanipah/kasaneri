/** 历史评价按游标追加。时间范围、抽样与裁剪只影响图形。 */
import { t } from '../../core/i18n';
import type { CardCurvePoint, CardInfoPayload } from '../../core/model';
import type { CardInfoHost } from './statistics-card';
import { svgEl } from './statistics-svg';

export function renderCardCurve(section: HTMLElement, host: CardInfoHost, data: CardInfoPayload, sequence: number) {
  const rows = [...data.curveHistory];
  let cursor = data.curveCursor;
  let days = 0;
  const ranges = host.el('div', '', 'chart-range');
  const count = host.el('span', '', 'preference-hint');
  count.setAttribute('aria-live', 'polite');
  const chart = host.el('div');
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'range-button';
  more.textContent = t('加载更早历史');
  const buttons = [0, 7, 30, 365].map(value => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'range-button';
    button.textContent = value ? t('近 {0} 天', value) : t('全部已加载');
    button.onclick = () => {
      days = value;
      draw();
    };
    ranges.append(button);
    return { button, value };
  });
  ranges.append(count, more);
  section.append(ranges, chart);

  const now = data.forecastAt;
  const prediction = data.memoryGap !== 'missing-fast' && data.retrievability !== null ? data.curve : [];
  const end = Math.max(now + (prediction.at(-1)?.days ?? 0) * 86400000, rows[0]?.at ?? 0);
  const draw = () => {
    for (const { button, value } of buttons) {
      button.classList.toggle('is-active', days === value);
      button.setAttribute('aria-pressed', String(days === value));
    }
    count.textContent = t('已加载 {0} 条评价', host.number(rows.length));
    if (cursor) ranges.append(more);
    else more.remove();
    const start = days ? now - days * 86400000 : Math.min(now - 1, rows.at(-1)?.at ?? now);
    chart.replaceChildren();
    const visible = rows.filter(row => Math.max(row.at, row.until) >= start);
    if (visible.length || prediction.length)
      plot(chart, host, visible, start, end, data.settings.desiredRetention, now, prediction);
    else chart.append(host.el('p', t('这段时间没有评价。'), 'preference-hint'));
    if (!prediction.length)
      chart.append(
        host.el(
          'p',
          data.memoryGap === 'missing-fast'
            ? t('已学卡缺少 FSRS-7 快轨，记忆预测不可用。')
            : t('当前状态与未来预测不可用。'),
          'preference-hint',
        ),
      );
    if (data.memoryGap === 'history-gap') chart.append(host.el('p', t('复习历史不完整'), 'preference-hint'));
  };
  more.onclick = async () => {
    if (!cursor || more.disabled || host.sequence !== sequence) return;
    more.disabled = true;
    try {
      const next = await host.request<Pick<CardInfoPayload, 'curveHistory' | 'curveCursor'>>('cardInfo', {
        id: data.id,
        curveCursor: cursor,
      });
      if (host.sequence !== sequence || !section.isConnected) return;
      rows.push(...next.curveHistory);
      cursor = next.curveCursor;
      days = 0;
      more.textContent = t('加载更早历史');
      draw();
    } catch {
      more.textContent = t('加载失败，点击重试');
    } finally {
      more.disabled = false;
    }
  };
  draw();
}

function plot(
  chart: HTMLElement,
  host: CardInfoHost,
  rows: CardCurvePoint[],
  start: number,
  end: number,
  target: number,
  now: number,
  prediction: CardInfoPayload['curve'],
) {
  const sourceLabel = {
    replay: t('当前参数回放'),
    snapshot: t('历史快照'),
    gap: t('缺口断点'),
    excluded: t('不参与回放'),
  };
  const svg = svgEl('svg', {
    viewBox: '0 0 900 285',
    class: 'forgetting-curve',
    role: 'img',
    'aria-label': t('遗忘曲线'),
  });
  const x = (at: number) => ((at - start) / (end - start)) * 840;
  let floor = Math.min(0.75, target, ...prediction.map(p => p.probability));
  for (const row of rows) for (const probability of row.probabilities) floor = Math.min(floor, probability);
  floor = Math.floor(floor * 20) / 20;
  const y = (p: number) => 230 - ((p - floor) / (1 - floor)) * 210;
  const label = { fill: 'var(--text-faint)', 'font-size': 13 };
  for (let tick = 0; tick <= 5; tick++) {
    const p = floor + ((1 - floor) * tick) / 5;
    svg.append(svgEl('text', { ...label, x: 2, y: y(p) + 4 }, Math.round(p * 100) + '%'));
  }
  svg.append(
    svgEl('text', { ...label, x: 46, y: 267 }, host.date(start)),
    svgEl('text', { ...label, x: 886, y: 267, 'text-anchor': 'end' }, host.date(end)),
  );
  const area = svgEl('svg', { x: 46, width: 840, height: 245, overflow: 'hidden' });
  area.append(
    svgEl('line', {
      x1: 0,
      x2: 840,
      y1: y(target),
      y2: y(target),
      stroke: 'var(--text-faint)',
      'stroke-dasharray': '5 5',
    }),
  );
  const marker = x(now);
  const accent = '#d58429';
  area.append(svgEl('line', { x1: marker, x2: marker, y1: 14, y2: 240, stroke: accent, 'stroke-width': 1.5 }));
  const seen = new Set<string>();
  let sampled = false;
  const colors = { gap: '#de885d', excluded: 'var(--text-faint)', snapshot: '#ae89d6', replay: 'var(--text-normal)' };
  const sources = new Set<CardCurvePoint['source']>();
  for (const row of rows) {
    const source = sourceLabel[row.source];
    const at = x(row.at);
    const probabilities = row.probabilities;
    const color = colors[row.source];
    const stroke = probabilities[probabilities.length - 1] >= target ? '#4f9f74' : '#5b8ec9';
    // 密集区按像素列、来源与达标状态保留代表点，断点不会被普通点吞掉。
    if (rows.length > 8192) {
      const key = [Math.floor(at), row.source, stroke].join('/');
      if (seen.has(key) && x(row.until) - at < 1) {
        sampled = true;
        continue;
      }
      seen.add(key);
    }
    sources.add(row.source);
    const group = svgEl('g', { 'data-id': row.id, 'data-source': row.source });
    group.append(svgEl('title', {}, [host.date(row.at), source, t('评价') + ' ' + row.rating].join(' · ')));
    if (probabilities.length > 1) {
      const d = probabilities
        .map((p, i) => {
          const time = row.at + ((row.until - row.at) * i) / (probabilities.length - 1);
          return (i ? 'L' : 'M') + x(time).toFixed(2) + ',' + y(p).toFixed(2);
        })
        .join(' ');
      group.append(svgEl('path', { d, stroke, 'stroke-width': 1.6, fill: 'none' }));
    }
    if (at >= 0)
      group.append(
        svgEl('circle', {
          cx: at,
          cy: probabilities.length ? y(probabilities[0]) : row.source === 'gap' ? 235 : 226,
          r: 2.6,
          fill: color,
        }),
      );
    area.append(group);
  }
  const current = prediction[0];
  if (current) {
    const d = prediction
      .map(
        ({ days, probability }, i) =>
          (i ? 'L' : 'M') + x(now + days * 86400000).toFixed(2) + ',' + y(probability).toFixed(2),
      )
      .join(' ');
    const line = svgEl('path', { d, stroke: accent, 'stroke-width': 2, fill: 'none', 'data-phase': 'forecast' });
    line.append(svgEl('title', {}, t('假设不再复习，按当前牌组参数预测。')));
    const dot = svgEl('circle', {
      cx: marker,
      cy: y(current.probability),
      r: 4.5,
      fill: accent,
      'data-phase': 'current',
      'data-at': now,
    });
    dot.append(
      svgEl('title', {}, [host.date(now), t('当前可回忆率'), host.number(current.probability * 100) + '%'].join(' · ')),
    );
    area.append(line, dot);
  }
  svg.append(area);
  const legend = host.el('p', '', 'preference-hint');
  for (const source of sources) {
    const dot = host.el('span', '●');
    dot.style.color = colors[source];
    legend.append(dot, ' ' + sourceLabel[source] + '　');
  }
  if (current) {
    const dot = host.el('span', '●');
    dot.style.color = accent;
    legend.append(dot, ' ', t('当前状态'), ' · ', host.date(now), ' · ', host.number(current.probability * 100) + '%');
  }
  chart.append(svg, legend);
  if (current)
    chart.append(
      host.el('p', t('橙点为当前记忆状态的估计值。橙线按当前牌组参数预测，假设不再复习。'), 'preference-hint'),
    );
  if (sampled) chart.append(host.el('p', t('历史评价已抽样绘制，图形为近似结果。'), 'preference-hint'));
  if (sources.has('replay') || sources.has('snapshot'))
    chart.append(host.el('p', t('绿色表示达到目标记忆率，蓝色表示低于目标，虚线表示目标。'), 'preference-hint'));
}
