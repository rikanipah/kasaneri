/** 真实保留率、逐小时与回答按钮统计卡片渲染。 */
import { t } from '../../core/i18n';
import type * as M from '../../core/model';
import {
  defaultBounds,
  el,
  fmtInt,
  fmtNum,
  hideStatsTooltip,
  onStatsLeave,
  interpolateBlues,
  makeCard,
  makeRadioGroup,
  niceTicks,
  renderHistogramSvg,
  showStatsTooltip,
  type BarColumn,
} from './statistics-svg';

export function renderTrueRetentionCard(trueRetention: M.TrueRetentionData, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(
    t('记忆保留率'),
    t(
      '按学习日统计，近几天含今天。计入复习、筛选复习和上次间隔至少 1 天的学习与重学。重来为失败，其余评价为通过。',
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
  card.classList.add('stats-answer-card');
  const host = el('div', '', 'stats-answers');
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
    const table = el('table', '', 'stats-answer-table');
    const header = table.createTHead().insertRow();
    for (const title of [
      t('学习状态'),
      t('复习次数'),
      t('通过率'),
      grp.missingTime ? t('已记录用时（秒）') : t('用时（秒）'),
    ]) {
      const th = el('th', title);
      th.scope = 'col';
      header.append(th);
    }
    const rows = table.createTBody();
    function summary(section: HTMLTableSectionElement, label: string, counts: number[], ms: number | null) {
      const total = counts.reduce((a, b) => a + b, 0);
      const tr = section.insertRow();
      const th = el('th', label);
      th.scope = 'row';
      tr.append(
        th,
        el('td', fmtInt(total)),
        el('td', total ? fmtNum((100 * (total - counts[0])) / total, 1) + '%' : t('不可用')),
        el('td', ms == null || !total ? t('不可用') : fmtNum(ms / 1000, 3)),
      );
      return tr;
    }

    const ratings = [t('重来'), t('困难'), t('良好'), t('简单')];
    const totals = ratings.map((_, i) => groups.reduce((sum, g) => sum + g.counts[i], 0));
    summary(
      table.createTFoot(),
      t('总计'),
      totals,
      groups
        .filter(g => g.counts.some(Boolean))
        .reduce<number | null>((sum, g) => (g.ms == null ? sum : (sum ?? 0) + g.ms), null),
    );
    const legend = el('div', '', 'stats-answer-legend');
    ratings.forEach((label, i) => {
      const item = el('span', label);
      item.append(el('strong', fmtInt(totals[i])));
      legend.append(item);
    });
    const peak = Math.max(1, ...groups.flatMap(group => group.counts));
    const scale = niceTicks(0, peak, Math.min(4, peak));
    const plot = el('div', '', 'stats-answer-plot');
    const axis = el('div', '', 'stats-answer-axis');
    axis.setAttribute('aria-hidden', 'true');
    plot.style.setProperty('--tick-width', fmtInt(scale.max).length + 'ch');
    for (const n of scale.ticks) {
      const tick = el('span', fmtInt(n));
      tick.style.bottom = (100 * n) / scale.max + '%';
      axis.append(tick);
    }
    plot.append(axis);
    for (const group of groups) {
      const row = summary(rows, group.label, group.counts, group.ms);
      const column = el('div', '', 'stats-answer-group');
      column.tabIndex = 0;
      column.setAttribute('role', 'img');
      const bars = el('div', '', 'stats-answer-bars');
      const count = group.counts.reduce((sum, n) => sum + n, 0);
      const correct = count - group.counts[0];
      const lines = [group.label];
      group.counts.forEach((n, i) => {
        const bar = el('span');
        bar.style.height = n ? `max(2px, ${(100 * n) / scale.max}%)` : '0';
        bars.append(bar);
        const share = count ? ` (${fmtNum((100 * n) / count, 1)}%)` : '';
        lines.push(`${ratings[i]}  ${fmtInt(n)}${share}`);
      });
      if (count) {
        lines.push(
          t('本组正确率：{0}%（{1}/{2}）', fmtNum((100 * correct) / count, 1), fmtInt(correct), fmtInt(count)),
        );
      } else {
        bars.append(el('small', fmtInt(0)));
      }
      column.setAttribute('aria-label', lines.join(', '));
      column.append(bars, el('span', group.label));
      const show = (ev: MouseEvent) => {
        row.classList.add('is-active');
        showStatsTooltip(ev, lines, host);
      };
      const hide = () => {
        row.classList.remove('is-active');
        hideStatsTooltip();
      };
      column.addEventListener('mousemove', show);
      column.addEventListener('click', show);
      onStatsLeave(column, hide);
      column.addEventListener('focus', () => {
        const rect = column.getBoundingClientRect();
        show(new MouseEvent('focus', { clientX: rect.left + rect.width / 2, clientY: rect.top }));
      });
      column.addEventListener('blur', hide);
      column.addEventListener('keydown', ev => {
        if (ev.key === 'Escape') hide();
      });
      plot.append(column);
    }
    host.replaceChildren(legend, plot, table);
  };
  draw();
  return card;
}
