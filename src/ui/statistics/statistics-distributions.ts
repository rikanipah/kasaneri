/** 分布与比率类统计卡片：卡片数量、间隔/稳定期、难度、可提取性、保留率、逐小时与回答按钮。 */
import { t } from '../../core/i18n';
import {
  defaultBounds,
  drawAxes,
  el,
  fmtDurationDays,
  fmtInt,
  fmtNum,
  hideStatsTooltip,
  interpolateBlues,
  interpolateRdYlGn,
  makeCard,
  makeCheckbox,
  makeRadioGroup,
  niceTicks,
  percentileCutoff,
  renderHistogramSvg,
  renderSummaryTable,
  showStatsTooltip,
  svgEl,
  type BarColumn,
} from './statistics-svg';

export function renderCardCountsCard(cardCounts: any): HTMLElement {
  const { card, body } = makeCard(t('卡片数量'));
  let separateInactive = true;
  const controls = el('div', '', 'stats-controls-row');
  controls.append(
    makeCheckbox(t('分开统计暂停/搁置的卡片'), separateInactive, checked => {
      separateInactive = checked;
      draw();
    }),
  );
  const layout = el('div', '', 'stats-pie-layout');
  body.append(controls, layout);

  const draw = () => {
    const set = separateInactive ? cardCounts?.excludingInactive || {} : cardCounts?.includingInactive || {};
    const rows = [
      { label: t('未学习'), count: Number(set.newCards || 0), color: '#6baed6' },
      { label: t('学习中'), count: Number(set.learn || 0), color: '#fd8d3c' },
      { label: t('重学中'), count: Number(set.relearn || 0), color: '#f46d43' },
      { label: t('欠熟练'), count: Number(set.young || 0), color: '#74c476' },
      { label: t('已熟练'), count: Number(set.mature || 0), color: '#31a354' },
      ...(separateInactive
        ? [
            { label: t('已暂停'), count: Number(set.suspended || 0), color: '#f0d44c' },
            { label: t('已搁置'), count: Number(set.buried || 0), color: '#868e96' },
          ]
        : []),
    ];
    const total = Number(set.total || rows.reduce((s, r) => s + r.count, 0));
    const size = 220,
      cx = 110,
      cy = 110,
      r = 96;
    const svg = svgEl('svg', {
      viewBox: `0 0 ${size} ${size}`,
      class: 'stats-pie-svg',
      role: 'img',
      'aria-label': t('卡片数量'),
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
        shape.addEventListener('mouseleave', hideStatsTooltip);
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
      const pct = total ? (row.count / total) * 100 : 0;
      tr.append(nameTd, el('td', fmtInt(row.count), 'is-num'), el('td', `${fmtNum(pct, 2)}%`, 'is-num'));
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

export function renderIntervalDistributionCard(
  dist: any,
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
      { value: 'all', label: t('全部时间') },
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
      .filter(([, v]) => v > 0);
    if (!entries.length) {
      host.replaceChildren(el('p', t('暂无数据'), 'stats-empty-center'));
      footer.replaceChildren();
      return;
    }
    const maxDay =
      mode === '1m'
        ? 30
        : mode === '50'
          ? percentileCutoff(bins, 0.5)
          : mode === '95'
            ? percentileCutoff(bins, 0.95)
            : Math.max(1, ...entries.map(([k]) => k));
    const step = Math.max(1, Math.ceil(maxDay / 65));
    const columns: BarColumn[] = [];
    for (let start = 0; start <= maxDay; start += step) {
      const end = start + step;
      let count = 0;
      for (let d = start; d < end && d <= maxDay; d++) count += Number(bins[String(d)] || 0);
      const ratio = start / Math.max(1, maxDay);
      const color = interpolateBlues(0.35 + ratio * 0.45);
      const rangeLabel = step === 1 ? t('{0} 天', start) : t('{0}–{1} 天', start, Math.min(maxDay, end - 1));
      columns.push({
        x0: start,
        x1: end,
        segments: [{ value: count, color }],
        tooltip: cum => [rangeLabel, t('{0} 张卡片', fmtInt(count)), t('累计：{0}', fmtInt(cum))],
      });
    }
    host.replaceChildren(renderHistogramSvg(title, columns, { domainX: [0, maxDay + step], cumulative: true }));
    footer.replaceChildren(renderSummaryTable([[medianLabel, fmtDurationDays(Number(dist?.median || 0))]]));
  };
  draw();
  return card;
}

export function renderDifficultyCard(difficulty: any): HTMLElement {
  const { card, body } = makeCard(t('卡片难度'), t('卡片难度越高，记忆稳定期提升越慢。'));
  const bins: Record<string, number> = difficulty?.bins || {};
  let mode: '50' | '95' | '100' | 'all' = 'all';
  const controls = makeRadioGroup(
    [
      { value: '50', label: '50%' },
      { value: '95', label: '95%' },
      { value: '100', label: '100%' },
      { value: 'all', label: t('全部时间') },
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
    const xMax = Math.min(100, Math.max(5, Math.ceil(maxPct / 5) * 5));
    const columns: BarColumn[] = [];
    for (let p = 0; p < xMax; p += 5) {
      let count = 0;
      for (let k = p; k < p + 5; k++) count += Number(bins[String(k)] || 0);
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
    footer.replaceChildren(renderSummaryTable([[t('难度中位数'), `${fmtNum(Number(difficulty?.median || 0), 0)}%`]]));
  };
  draw();
  return card;
}

export function renderRetrievabilityCard(retrievability: any): HTMLElement {
  const { card, body } = makeCard(t('卡片记忆可提取性'), t('您能够成功回忆卡片内容的概率。'));
  const bins: Record<string, number> = retrievability?.bins || {};
  let mode: '50' | '95' | '100' | 'all' = 'all';
  const controls = makeRadioGroup(
    [
      { value: '50', label: '50%' },
      { value: '95', label: '95%' },
      { value: '100', label: '100%' },
      { value: 'all', label: t('全部时间') },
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
    const minPct =
      mode === '50'
        ? 100 - percentileCutoff(bins, 0.5)
        : mode === '95'
          ? Math.max(0, 100 - percentileCutoff(bins, 0.95))
          : 0;
    const xMin = Math.floor(Math.max(0, Math.min(80, minPct)) / 5) * 5;
    const columns: BarColumn[] = [];
    for (let p = xMin; p < 100; p += 5) {
      let count = 0;
      for (let k = p; k < p + 5; k++) count += Number(bins[String(k)] || 0);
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
        [t('平均记忆可提取性'), `${fmtNum(Number(retrievability?.average || 0), 0)}%`],
        [t('预估习得总数'), t('{0} 张卡片', fmtInt(Number(retrievability?.estimatedKnown || 0)))],
      ]),
    );
  };
  draw();
  return card;
}

export function renderTrueRetentionCard(trueRetention: any, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(t('记忆保留率'), t('间隔大于等于 1 天的卡片的通过率'));
  let filter: 'young' | 'mature' | 'all' = 'all';
  const controls = makeRadioGroup(
    [
      { value: 'young', label: t('欠熟练') },
      { value: 'mature', label: t('已熟练') },
      { value: 'all', label: t('所有') },
    ],
    filter,
    val => {
      filter = val;
      draw();
    },
  );
  const host = el('div', '', 'stats-retention-wrap');
  body.append(controls, host);

  const pctText = (passed: number, failed: number) => {
    const total = passed + failed;
    return total ? `${fmtNum((passed / total) * 100, 1)}%` : '-';
  };

  const draw = () => {
    const rows: Array<[string, any]> = [
      [t('今天'), trueRetention?.today],
      [t('昨天'), trueRetention?.yesterday],
      [t('上周'), trueRetention?.week],
      [t('上个月'), trueRetention?.month],
      [t('近一年'), trueRetention?.year],
      ...(span === 'all' ? [[t('全部'), trueRetention?.allTime] as [string, any]] : []),
    ];
    const table = el('table', '', 'stats-retention-table');
    const thead = el('thead');
    const headTr = el('tr');
    headTr.append(el('th', ''));
    if (filter === 'all') {
      headTr.append(
        el('th', t('欠熟练'), 'is-young'),
        el('th', t('已熟练'), 'is-mature'),
        el('th', t('总计')),
        el('th', t('总数'), 'is-muted'),
      );
    } else {
      headTr.append(el('th', t('通过')), el('th', t('失败')), el('th', t('保留率')), el('th', t('总数'), 'is-muted'));
    }
    thead.append(headTr);
    const tbody = el('tbody');
    for (const [label, b] of rows) {
      const yp = Number(b?.youngPassed || 0),
        yf = Number(b?.youngFailed || 0);
      const mp = Number(b?.maturePassed || 0),
        mf = Number(b?.matureFailed || 0);
      const tr = el('tr');
      tr.append(el('th', label));
      if (filter === 'all') {
        const total = yp + yf + mp + mf;
        tr.append(
          el('td', pctText(yp, yf), 'is-young'),
          el('td', pctText(mp, mf), 'is-mature'),
          el('td', pctText(yp + mp, yf + mf), 'is-strong'),
          el('td', fmtInt(total), 'is-muted'),
        );
      } else {
        const p = filter === 'young' ? yp : mp,
          f = filter === 'young' ? yf : mf;
        tr.append(
          el('td', fmtInt(p), 'is-young'),
          el('td', fmtInt(f), 'is-fail'),
          el('td', pctText(p, f), 'is-strong'),
          el('td', fmtInt(p + f), 'is-muted'),
        );
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    host.replaceChildren(table);
  };
  draw();
  return card;
}

export function renderHourlyCard(hourlyBreakdown: any, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(t('逐小时分析'), t('当天逐小时的复习成功率。'));
  let range: 'oneMonth' | 'threeMonths' | 'oneYear' | 'allTime' = 'oneYear';
  const opts: Array<{ value: 'oneMonth' | 'threeMonths' | 'oneYear' | 'allTime'; label: string }> = [
    { value: 'oneMonth', label: t('1 个月') },
    { value: 'threeMonths', label: t('3 个月') },
    { value: 'oneYear', label: t('1 年') },
  ];
  if (span === 'all') opts.push({ value: 'allTime', label: t('全部时间') });
  const controls = makeRadioGroup(opts, range, val => {
    range = val;
    draw();
  });
  const host = el('div', '', 'stats-full');
  body.append(controls, host);

  const draw = () => {
    const arr: Array<{ total: number; correct: number }> = hourlyBreakdown?.[range] || [];
    const maxTotal = Math.max(1, ...arr.map(h => Number(h?.total || 0)));
    const bounds = defaultBounds();
    const left = bounds.marginLeft,
      right = bounds.width - bounds.marginRight;
    const xStep = (right - left) / 24;

    const columns: BarColumn[] = [];
    const rightPercentPoints: Array<{ x: number; pct: number }> = [];
    const explicitXTicks: Array<{ x: number; label: string }> = [];

    for (let h = 0; h < 24; h++) {
      const total = Number(arr[h]?.total || 0);
      const correct = Number(arr[h]?.correct || 0);
      const rate = total ? (correct / total) * 100 : NaN;
      const color = interpolateBlues(0.12 + (total / maxTotal) * 0.68);
      rightPercentPoints.push({ x: h + 0.5, pct: rate });
      explicitXTicks.push({ x: left + (h + 0.5) * xStep, label: String(h) });
      columns.push({
        x0: h,
        x1: h + 1,
        segments: [{ value: total, color }],
        tooltip: () => [
          `${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`,
          t('回答次数：{0}', fmtInt(total)),
          total ? t('成功率：{0}%（{1}/{2}）', fmtNum(rate, 1), fmtInt(correct), fmtInt(total)) : t('成功率：—'),
        ],
      });
    }
    host.replaceChildren(
      renderHistogramSvg(t('逐小时分析'), columns, {
        domainX: [0, 24],
        rightPercentPoints,
        explicitXTicks,
      }),
    );
  };
  draw();
  return card;
}

export function renderAnswerButtonsCard(answerButtons: any, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(t('回答按钮'), t('按下每个按钮的次数。'));
  let range: 'oneMonth' | 'threeMonths' | 'oneYear' | 'allTime' = 'oneYear';
  const opts: Array<{ value: 'oneMonth' | 'threeMonths' | 'oneYear' | 'allTime'; label: string }> = [
    { value: 'oneMonth', label: t('1 个月') },
    { value: 'threeMonths', label: t('3 个月') },
    { value: 'oneYear', label: t('1 年') },
  ];
  if (span === 'all') opts.push({ value: 'allTime', label: t('全部时间') });
  const controls = makeRadioGroup(opts, range, val => {
    range = val;
    draw();
  });
  const host = el('div', '', 'stats-full');
  body.append(controls, host);

  const draw = () => {
    const grp = answerButtons?.[range] || { learning: [0, 0, 0, 0], young: [0, 0, 0, 0], mature: [0, 0, 0, 0] };
    const groups = [
      { label: t('学习中'), counts: grp.learning || [0, 0, 0, 0] },
      { label: t('欠熟练'), counts: grp.young || [0, 0, 0, 0] },
      { label: t('已熟练'), counts: grp.mature || [0, 0, 0, 0] },
    ];
    const btnLabels = [t('重来'), t('困难'), t('良好'), t('简单')];
    const btnColors = [interpolateRdYlGn(0), interpolateRdYlGn(0.32), interpolateRdYlGn(0.72), interpolateRdYlGn(0.95)];
    const allCounts = groups.flatMap(g => g.counts.map(Number));
    const maxVal = Math.max(1, ...allCounts);
    const yInfo = niceTicks(0, maxVal, 4);

    const bounds = defaultBounds();
    const left = bounds.marginLeft,
      right = bounds.width - bounds.marginRight;
    const top = bounds.marginTop,
      bottom = bounds.height - bounds.marginBottom;
    const yScale = (v: number) => bottom - (v / yInfo.max) * (bottom - top);
    const groupW = (right - left) / 3;

    const svgHost = el('div', '', 'stats-svg-host');
    const svg = svgEl('svg', {
      viewBox: `0 0 ${bounds.width} ${bounds.height}`,
      class: 'anki-graph-svg',
      role: 'img',
      'aria-label': t('回答按钮'),
    });

    drawAxes(
      svg,
      bounds,
      yInfo.ticks,
      yScale,
      groups.map((g, i) => ({ x: left + (i + 0.5) * groupW, label: g.label })),
    );

    const barsGroup = svgEl('g', { class: 'bars' });
    const hoverGroup = svgEl('g', { class: 'hover-columns' });
    const barW = Math.min(28, groupW * 0.18);
    const barGap = 3;
    const clusterW = 4 * barW + 3 * barGap;

    groups.forEach((g, gi) => {
      const gx = left + gi * groupW + (groupW - clusterW) / 2;
      const groupTotal = g.counts.reduce((s: number, n: number) => s + Number(n || 0), 0);
      const groupCorrect = g.counts.slice(1).reduce((s: number, n: number) => s + Number(n || 0), 0);
      const correctPct = groupTotal ? fmtNum((groupCorrect / groupTotal) * 100, 1) : '0';
      g.counts.forEach((raw: number, bi: number) => {
        const val = Number(raw || 0);
        const h = val > 0 ? Math.max(1.5, (val / yInfo.max) * (bottom - top)) : 0;
        const bx = gx + bi * (barW + barGap);
        barsGroup.append(svgEl('rect', { x: bx, y: bottom - h, width: barW, height: h, rx: 1, fill: btnColors[bi]! }));
        const hit = svgEl('rect', { x: bx, y: top, width: barW, height: bottom - top });
        hit.addEventListener('mousemove', ev => {
          const pct = groupTotal ? fmtNum((val / groupTotal) * 100, 1) : '0';
          showStatsTooltip(
            ev,
            [
              `${g.label} · ${btnLabels[bi]}`,
              `${fmtInt(val)} (${pct}%)`,
              t('本组正确率：{0}%（{1}/{2}）', correctPct, fmtInt(groupCorrect), fmtInt(groupTotal)),
            ],
            svgHost,
          );
        });
        hit.addEventListener('mouseleave', hideStatsTooltip);
        hoverGroup.append(hit);
      });
    });

    svg.append(barsGroup, hoverGroup);
    svgHost.append(svg);
    host.replaceChildren(svgHost);
  };
  draw();
  return card;
}
