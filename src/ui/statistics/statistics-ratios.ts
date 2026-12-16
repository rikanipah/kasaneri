/** 真实保留率、逐小时与回答按钮统计卡片渲染。 */
import { t } from '../../core/i18n';
import type * as M from '../../core/model';
import {
  defaultBounds,
  drawAxes,
  el,
  fmtInt,
  fmtNum,
  hideStatsTooltip,
  interpolateBlues,
  interpolateRdYlGn,
  makeCard,
  makeRadioGroup,
  niceTicks,
  renderHistogramSvg,
  showStatsTooltip,
  svgEl,
  type BarColumn,
} from './statistics-svg';

export function renderTrueRetentionCard(trueRetention: M.TrueRetentionData, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(
    t('记忆保留率'),
    t(
      '按本地学习日统计，近几天含今天。计入复习、筛选复习和上次间隔至少 1 天的学习与重学。重来为失败，其余评价为通过。',
    ),
  );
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
    return total ? `${fmtNum((passed / total) * 100, 1)}%` : t('不可用');
  };

  const draw = () => {
    const rows: Array<[string, M.TrueRetentionBucket | undefined]> = [
      [t('今天'), trueRetention?.today],
      [t('昨天'), trueRetention?.yesterday],
      [t('近 {0} 天', 7), trueRetention?.week],
      [t('近 {0} 天', 30), trueRetention?.month],
      [t('近 {0} 天', 365), trueRetention?.year],
      ...(span === 'all' ? [[t('全部'), trueRetention?.allTime] as [string, M.TrueRetentionBucket | undefined]] : []),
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

export function renderHourlyCard(hourlyBreakdown: M.HourlyBreakdownData, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(t('逐小时分析'), t('当天逐小时的复习成功率。'));
  let range: 'oneMonth' | 'threeMonths' | 'oneYear' | 'allTime' = 'oneYear';
  const opts: Array<{ value: 'oneMonth' | 'threeMonths' | 'oneYear' | 'allTime'; label: string }> = [
    { value: 'oneMonth', label: t('近 {0} 天', 30) },
    { value: 'threeMonths', label: t('近 {0} 天', 90) },
    { value: 'oneYear', label: t('近 {0} 天', 365) },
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

export function renderAnswerButtonsCard(answerButtons: M.AnswerButtonsData, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(t('回答按钮'), t('按下每个按钮的次数。'));
  let range: 'oneMonth' | 'threeMonths' | 'oneYear' | 'allTime' = 'oneYear';
  const opts: Array<{ value: 'oneMonth' | 'threeMonths' | 'oneYear' | 'allTime'; label: string }> = [
    { value: 'oneMonth', label: t('近 {0} 天', 30) },
    { value: 'threeMonths', label: t('近 {0} 天', 90) },
    { value: 'oneYear', label: t('近 {0} 天', 365) },
  ];
  if (span === 'all') opts.push({ value: 'allTime', label: t('全部时间') });
  const controls = makeRadioGroup(opts, range, val => {
    range = val;
    draw();
  });
  const host = el('div', '', 'stats-full');
  body.append(controls, host);

  const draw = () => {
    const grp = answerButtons?.[range];
    if (!grp) {
      host.replaceChildren(el('p', t('不可用')));
      return;
    }
    const groups = [
      { label: t('学习中'), counts: grp.learning, ms: grp.durationMs.learning },
      { label: t('欠熟练'), counts: grp.young, ms: grp.durationMs.young },
      { label: t('已熟练'), counts: grp.mature, ms: grp.durationMs.mature },
      { label: t('筛选复习'), counts: grp.filtered, ms: grp.durationMs.filtered },
    ];
    const table = el('table', '', 'stats-retention-table');
    const header = el('tr');
    header.append(...['', t('复习次数'), t('通过率'), t('用时（秒）')].map(label => el('th', label)));
    table.append(header);
    const summary = (label: string, counts: number[], ms: number | null) => {
      const total = counts.reduce((a, b) => a + b, 0);
      const tr = el('tr');
      tr.append(
        el('th', label),
        el('td', fmtInt(total)),
        el('td', total ? fmtNum((100 * (total - counts[0])) / total, 1) + '%' : t('不可用')),
        el('td', ms == null || !total ? t('不可用') : fmtNum(ms / 1000, 3)),
      );
      table.append(tr);
    };
    for (const group of groups) summary(group.label, group.counts, group.ms);
    summary(
      t('总计'),
      [0, 1, 2, 3].map(i => groups.reduce((sum, g) => sum + g.counts[i], 0)),
      groups.reduce<number | null>((sum, g) => (sum == null || g.ms == null ? null : sum + g.ms), 0),
    );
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
    const groupW = (right - left) / groups.length;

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
              groupTotal ? `${fmtInt(val)} (${pct}%)` : fmtInt(val),
              !groupTotal
                ? t('不可用')
                : t('本组正确率：{0}%（{1}/{2}）', correctPct, fmtInt(groupCorrect), fmtInt(groupTotal)),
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
    host.replaceChildren(svgHost, table);
  };
  draw();
  return card;
}
