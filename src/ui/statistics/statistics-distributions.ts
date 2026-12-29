/** 分布与比率类统计卡片：卡片数量、间隔/稳定期、难度、可提取性、保留率、逐小时与回答按钮。 */
import { t } from '../../core/i18n';
import type * as M from '../../core/model';
import {
  defaultBounds,
  el,
  fmtDurationDays,
  fmtInt,
  fmtNum,
  onStatsLeave,
  interpolateBlues,
  interpolateRdYlGn,
  makeCard,
  makeCheckbox,
  makeRadioGroup,
  percentileCutoff,
  renderHistogramSvg,
  renderSummaryTable,
  showStatsTooltip,
  svgEl,
  type BarColumn,
} from './statistics-svg';
type PieRow = { label: string; count: number; color: string };

function renderPieCard(
  title: string,
  toggleLabel: string,
  rowsFor: (separateInactive: boolean) => { rows: PieRow[]; total: number },
): HTMLElement {
  const { card, body } = makeCard(title);
  let separateInactive = true;
  const controls = el('div', '', 'stats-controls-row');
  controls.append(
    makeCheckbox(toggleLabel, separateInactive, checked => {
      separateInactive = checked;
      draw();
    }),
  );
  const layout = el('div', '', 'stats-pie-layout');
  body.append(controls, layout);

  const draw = () => {
    const { rows, total } = rowsFor(separateInactive);
    const size = 220,
      cx = 110,
      cy = 110,
      r = 96;
    const svg = svgEl('svg', {
      viewBox: `0 0 ${size} ${size}`,
      class: 'stats-pie-svg',
      role: 'img',
      'aria-label': title,
    });
    if (total <= 0) {
      svg.append(svgEl('circle', { cx, cy, r, fill: 'var(--background-hover)' }));
    } else {
      let angle = -Math.PI / 2;
      for (const row of rows) {
        if (row.count <= 0) continue;
        const slice = (row.count / total) * Math.PI * 2;
        const pct = fmtNum((row.count / total) * 100, 2) + '%';
        const shape =
          slice >= Math.PI * 2 - 0.0001
            ? svgEl('circle', { cx, cy, r, fill: row.color, class: 'stats-pie-slice' })
            : svgEl('path', {
                d: `M${cx},${cy} L${(cx + r * Math.cos(angle)).toFixed(2)},${(cy + r * Math.sin(angle)).toFixed(2)} A${r},${r} 0 ${slice > Math.PI ? 1 : 0},1 ${(cx + r * Math.cos(angle + slice)).toFixed(2)},${(cy + r * Math.sin(angle + slice)).toFixed(2)} Z`,
                fill: row.color,
                class: 'stats-pie-slice',
              });
        shape.addEventListener('mousemove', ev =>
          showStatsTooltip(ev, [row.label, `${fmtInt(row.count)} (${pct})`], layout),
        );
        shape.addEventListener('click', ev =>
          showStatsTooltip(ev, [row.label, fmtInt(row.count) + ' (' + pct + ')'], layout),
        );
        onStatsLeave(shape);
        svg.append(shape);
        angle += slice;
      }
    }

    const table = el('table', '', 'stats-pie-table');
    const tbody = el('tbody');
    for (const row of rows) {
      const tr = el('tr');
      const nameTd = el('td');
      const dot = el('i', '', 'stats-swatch');
      dot.style.background = row.color;
      nameTd.append(dot, el('span', row.label));
      const pct = total ? fmtNum((row.count / total) * 100, 2) + '%' : '—';
      tr.append(nameTd, el('td', fmtInt(row.count), 'is-num'), el('td', pct, 'is-num'));
      tbody.append(tr);
    }
    const totalTr = el('tr', '', 'is-total');
    totalTr.append(el('td', t('总计')), el('td', fmtInt(total), 'is-num'), el('td', ''));
    tbody.append(totalTr);
    table.append(tbody);

    layout.replaceChildren(svg, table);
  };
  draw();
  return card;
}

export function renderCardCountsCard(cardCounts: M.CardCountsData): HTMLElement {
  return renderPieCard(t('复习卡片'), t('分开统计暂停/搁置的卡片'), separateInactive => {
    const set = separateInactive ? cardCounts?.excludingInactive || {} : cardCounts?.includingInactive || {};
    const rows: PieRow[] = [
      { label: t('未学习'), count: Number(set.newCards || 0), color: 'var(--stats-new)' },
      { label: t('学习中'), count: Number(set.learn || 0), color: 'var(--stats-learn)' },
      { label: t('重学中'), count: Number(set.relearn || 0), color: 'var(--stats-relearn)' },
      { label: t('欠熟练'), count: Number(set.young || 0), color: 'var(--stats-young)' },
      { label: t('已熟练'), count: Number(set.mature || 0), color: 'var(--stats-mature)' },
      ...(separateInactive
        ? [
            { label: t('已暂停'), count: Number(set.suspended || 0), color: 'var(--stats-suspended)' },
            { label: t('已搁置'), count: Number(set.buried || 0), color: '#868e96' },
          ]
        : []),
    ];
    return { rows, total: Number(set.total || rows.reduce((s, r) => s + r.count, 0)) };
  });
}

export function renderTodoCountsCard(todoCounts?: M.TodoCountsData): HTMLElement {
  return renderPieCard(t('待办卡片'), t('分开统计留存判断 / 已搁置的卡片'), separateInactive => {
    const set: Partial<M.TodoCountSet> =
      (separateInactive ? todoCounts?.excludingInactive : todoCounts?.includingInactive) || {};
    const rows: PieRow[] = [
      { label: t('新卡片'), count: Number(set.fresh || 0), color: 'var(--stats-new)' },
      { label: t('常规待办（已评价）'), count: Number(set.regular || 0), color: 'var(--stats-mature)' },
      { label: t('待办暂停检测卡'), count: Number(set.pausedCloze || 0), color: 'var(--stats-learn)' },
      { label: t('已完成'), count: Number(set.completed || 0), color: 'var(--stats-young)' },
      ...(separateInactive
        ? [
            { label: t('留存判断'), count: Number(set.hold || 0), color: 'var(--stats-suspended)' },
            { label: t('已搁置'), count: Number(set.buried || 0), color: '#868e96' },
          ]
        : []),
    ];
    return { rows, total: Number(set.total || rows.reduce((s, r) => s + r.count, 0)) };
  });
}

function medianText(dist: M.DistributionData, format: (n: number) => string) {
  if (dist.median == null || !Number.isFinite(dist.median)) return '—';
  const value = format(dist.median);
  return dist.sampled ? t('抽样近似值：{0}', value) : value;
}

export function renderIntervalDistributionCard(
  dist: M.DistributionData,
  title: string,
  subtitle: string,
  medianLabel: string,
): HTMLElement {
  const { card, body } = makeCard(title, subtitle);
  const bins: Record<string, number> = dist?.bins || {};
  let mode: '1m' | '50' | '95' | 'all' = '95';

  const controls = makeRadioGroup(
    [
      { value: '1m', label: t('1 个月') },
      { value: '50', label: '50%' },
      { value: '95', label: '95%' },
      { value: 'all', label: t('完整坐标') },
    ],
    mode,
    val => {
      mode = val;
      draw();
    },
  );
  const host = el('div', '', 'stats-full');
  const footer = el('div', '', '');
  body.append(controls, host, footer);

  const draw = () => {
    const entries = Object.entries(bins)
      .map(([k, v]) => [Number(k), Number(v)] as const)
      .filter(([k, v]) => Number.isSafeInteger(k) && k >= 0 && Number.isFinite(v) && v > 0);
    if (!entries.length) {
      host.replaceChildren(el('p', t('暂无数据'), 'stats-empty-center'));
      footer.replaceChildren();
      return;
    }
    const maximum = entries.reduce((max, [day]) => Math.max(max, day), 0);
    const maxDay = mode === '1m' ? 30 : mode === 'all' ? maximum : percentileCutoff(bins, Number(mode) / 100);
    // 仅访问已存在的键。长尾再稀疏也不遍历空白天数，末组包含截止当天。
    const step = Math.ceil((maxDay + 1) / 65);
    const counts = new Array<number>(Math.ceil((maxDay + 1) / step)).fill(0);
    let outside = 0;
    for (const [day, value] of entries) {
      if (day > maxDay) outside += value;
      else {
        const index = Math.floor(day / step);
        counts[index] = counts[index]! + value;
      }
    }
    const columns: BarColumn[] = counts.map((count, index) => {
      const start = index * step,
        end = Math.min(maxDay, start + step - 1);
      const color = interpolateBlues(0.35 + (start / Math.max(1, maxDay)) * 0.45);
      const rangeLabel = start === end ? t('{0} 天', start) : t('{0}–{1} 天', start, end);
      return {
        x0: index,
        x1: index + 1,
        segments: [{ value: count, color }],
        tooltip: cum => [rangeLabel, t('{0} 张卡片', fmtInt(count)), t('累计：{0}', fmtInt(cum))],
      };
    });
    const bounds = defaultBounds();
    const width = bounds.width - bounds.marginLeft - bounds.marginRight;
    const ticks = Math.min(5, counts.length - 1);
    const explicitXTicks = Array.from({ length: ticks + 1 }, (_, i) => {
      const index = Math.round((i * (counts.length - 1)) / Math.max(ticks, 1));
      return {
        x: bounds.marginLeft + ((index + 0.5) * width) / counts.length,
        label: fmtInt(i === ticks ? maxDay : index * step),
      };
    });
    host.replaceChildren(
      renderHistogramSvg(title, columns, { domainX: [0, counts.length], cumulative: true, explicitXTicks }),
    );
    const summary: [string, string][] = [
      [medianLabel, medianText(dist, fmtDurationDays)],
      [t('最高天数'), t('{0} 天', fmtInt(maximum))],
    ];
    if (outside) summary.push([t('范围外卡片'), fmtInt(outside)]);
    footer.replaceChildren(renderSummaryTable(summary));
  };
  draw();
  return card;
}

export function renderDifficultyCard(difficulty: M.DistributionData): HTMLElement {
  const { card, body } = makeCard(t('卡片难度'), t('卡片难度越高，记忆稳定期提升越慢。'));
  const bins: Record<string, number> = difficulty?.bins || {};
  let mode: '50' | '95' | '100' | 'all' = 'all';
  const controls = makeRadioGroup(
    [
      { value: '50', label: '50%' },
      { value: '95', label: '95%' },
      { value: '100', label: '100%' },
      { value: 'all', label: t('完整坐标') },
    ],
    mode,
    val => {
      mode = val;
      draw();
    },
  );
  const host = el('div', '', 'stats-full');
  const footer = el('div', '', '');
  body.append(controls, host, footer);

  const draw = () => {
    const total = Number(difficulty?.total || 0);
    if (!total) {
      host.replaceChildren(el('p', t('暂无数据'), 'stats-empty-center'));
      footer.replaceChildren();
      return;
    }
    const maxPct = mode === '50' ? percentileCutoff(bins, 0.5) : mode === '95' ? percentileCutoff(bins, 0.95) : 100;
    const xMax = Math.min(100, Math.max(5, (Math.floor(maxPct / 5) + 1) * 5));
    const columns: BarColumn[] = [];
    for (let p = 0; p < xMax; p += 5) {
      let count = 0;
      for (let k = p; k <= (p === 95 ? 100 : p + 4); k++) count += Number(bins[String(k)] || 0);
      const color = interpolateRdYlGn(1 - (p + 5) / 100);
      columns.push({
        x0: p,
        x1: p + 5,
        segments: [{ value: count, color }],
        tooltip: () => [`${p}%–${p + 5}%`, t('{0} 张卡片', fmtInt(count))],
      });
    }
    host.replaceChildren(
      renderHistogramSvg(t('卡片难度'), columns, { domainX: [0, xMax], xFormat: v => `${fmtInt(v)}%` }),
    );
    footer.replaceChildren(renderSummaryTable([[t('难度中位数'), medianText(difficulty, n => fmtNum(n, 0) + '%')]]));
  };
  draw();
  return card;
}

export function renderRetrievabilityCard(retrievability: M.RetrievabilityData): HTMLElement {
  const { card, body } = makeCard(t('卡片记忆可提取性'), t('您能够成功回忆卡片内容的概率。'));
  if (retrievability.unavailable)
    body.append(
      el(
        'p',
        t('已学卡缺少记忆状态，记忆预测不可用。') + ' ' + t('{0} 张卡片', fmtInt(retrievability.unavailable)),
        'preference-hint',
      ),
    );
  const bins: Record<string, number> = retrievability?.bins || {};
  let mode: '50' | '95' | '100' | 'all' = 'all';
  const controls = makeRadioGroup(
    [
      { value: '50', label: '50%' },
      { value: '95', label: '95%' },
      { value: '100', label: '100%' },
      { value: 'all', label: t('完整坐标') },
    ],
    mode,
    val => {
      mode = val;
      draw();
    },
  );
  const host = el('div', '', 'stats-full');
  const footer = el('div', '', '');
  body.append(controls, host, footer);

  const draw = () => {
    const total = Number(retrievability?.total || 0);
    if (!total) {
      host.replaceChildren(el('p', t('暂无数据'), 'stats-empty-center'));
      footer.replaceChildren();
      return;
    }
    const minPct = mode === '50' || mode === '95' ? percentileCutoff(bins, Number(mode) / 100, true) : 0;
    const xMin = Math.floor(Math.min(95, minPct) / 5) * 5;
    const columns: BarColumn[] = [];
    for (let p = xMin; p < 100; p += 5) {
      let count = 0;
      for (let k = p; k <= (p === 95 ? 100 : p + 4); k++) count += Number(bins[String(k)] || 0);
      const color = interpolateRdYlGn((p + 5) / 100);
      columns.push({
        x0: p,
        x1: p + 5,
        segments: [{ value: count, color }],
        tooltip: () => [`${p}%–${p + 5}%`, t('{0} 张卡片', fmtInt(count))],
      });
    }
    host.replaceChildren(
      renderHistogramSvg(t('卡片记忆可提取性'), columns, { domainX: [xMin, 100], xFormat: v => `${fmtInt(v)}%` }),
    );
    footer.replaceChildren(
      renderSummaryTable([
        [t('平均记忆可提取性'), retrievability.average == null ? '—' : fmtNum(retrievability.average, 0) + '%'],
        [
          t('预估习得总数'),
          retrievability.estimatedKnown == null ? '—' : t('{0} 张卡片', fmtInt(retrievability.estimatedKnown)),
        ],
      ]),
    );
  };
  draw();
  return card;
}

export { renderAnswerButtonsCard, renderHourlyCard, renderTrueRetentionCard } from './statistics-ratios';
