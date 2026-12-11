/** 时间序列类统计卡片：今天、预测、日程表、复习与新增。 */
import { t } from '../../core/i18n';
import {
  el,
  fmtInt,
  fmtMinutes,
  fmtNum,
  hideStatsTooltip,
  interpolateBlues,
  interpolateGreens,
  makeCard,
  makeCheckbox,
  makeRadioGroup,
  renderHistogramSvg,
  renderSummaryTable,
  showStatsTooltip,
  svgEl,
  type BarColumn,
} from './statistics-svg';
export { hideStatsTooltip } from './statistics-svg';
export {
  renderAnswerButtonsCard,
  renderCardCountsCard,
  renderDifficultyCard,
  renderHourlyCard,
  renderIntervalDistributionCard,
  renderRetrievabilityCard,
  renderTrueRetentionCard,
} from './statistics-distributions';

export function renderTodayCard(today: any): HTMLElement {
  const { card, body } = makeCard(t('今天'));
  const count = Number(today?.answerCount || 0);
  if (!count) {
    body.append(el('p', t('今天尚未学习任何卡片。'), 'stats-empty-center'));
    return card;
  }
  const avgSec = count ? Number(today.answerMillis || 0) / 1000 / count : 0;
  const correctRate = count ? (Number(today.correctCount || 0) / count) * 100 : 0;
  const matureCount = Number(today.matureCount || 0);
  const matureRate = matureCount ? (Number(today.matureCorrect || 0) / matureCount) * 100 : null;

  const lines = el('div', '', 'stats-today-lines');
  lines.append(
    el(
      'p',
      t(
        '今日学习了 {0} 张卡片，用时 {1}（平均 {2} 秒/张）',
        fmtInt(count),
        fmtMinutes(Number(today.answerMillis || 0)),
        fmtNum(avgSec, 1),
      ),
    ),
  );
  lines.append(
    el(
      'p',
      t(
        '答对率：{0}%（学习 {1} · 复习 {2} · 重学 {3}）',
        fmtNum(correctRate, 1),
        fmtInt(Number(today.learnCount || 0)),
        fmtInt(Number(today.reviewCount || 0)),
        fmtInt(Number(today.relearnCount || 0)),
      ),
    ),
  );
  if (matureRate !== null) {
    lines.append(
      el(
        'p',
        t(
          '已熟练卡片正确率：{0}%（{1}/{2}）',
          fmtNum(matureRate, 1),
          fmtInt(Number(today.matureCorrect || 0)),
          fmtInt(matureCount),
        ),
      ),
    );
  }
  body.append(lines);
  return card;
}

export function renderReadingTodayCard(today: any): HTMLElement {
  const { card, body } = makeCard(t('今天'));
  const count = Number(today?.actionCount || 0);
  if (!count) {
    body.append(el('p', t('今天尚未处理任何待办卡片。'), 'stats-empty-center'));
    return card;
  }
  const lines = el('div', '', 'stats-today-lines');
  lines.append(
    el(
      'p',
      t(
        '今日处理了 {0} 次待办（读完 {1} · 稍后 {2} · 置于末尾 {3} · 完成 {4}）',
        fmtInt(count),
        fmtInt(Number(today.readCount || 0)),
        fmtInt(Number(today.laterCount || 0)),
        fmtInt(Number(today.soonCount || 0)),
        fmtInt(Number(today.doneCount || 0)),
      ),
    ),
  );
  body.append(lines);
  return card;
}

export function renderFutureDueCard(futureDue: any): HTMLElement {
  const { card, body } = makeCard(t('预测'), t('将来到期的复习的数目'));
  const daysMap: Record<string, number> = futureDue?.days || {};
  const dailyLoad = Number(futureDue?.dailyLoad || 0);
  let showBacklog = true;
  let range: '1m' | '3m' | '1y' | 'all' = '1m';

  const controls = el('div', '', 'stats-controls-row');
  controls.append(
    makeCheckbox(t('积压'), showBacklog, checked => {
      showBacklog = checked;
      draw();
    }),
  );
  controls.append(
    makeRadioGroup(
      [
        { value: '1m', label: t('1 个月') },
        { value: '3m', label: t('3 个月') },
        { value: '1y', label: t('1 年') },
        { value: 'all', label: t('全部时间') },
      ],
      range,
      val => {
        range = val;
        draw();
      },
    ),
  );
  const host = el('div', '', 'stats-full');
  const footer = el('div', '', '');
  body.append(controls, host, footer);

  const draw = () => {
    const allKeys = Object.keys(daysMap).map(Number).filter(Number.isFinite);
    const maxKey = allKeys.length ? Math.max(1, ...allKeys) : 31;
    const minKey = allKeys.length ? Math.min(0, ...allKeys) : 0;
    const xMax = range === '1m' ? 31 : range === '3m' ? 90 : range === '1y' ? 365 : Math.max(31, maxKey);
    const xMin = showBacklog ? Math.min(0, Math.max(minKey, -xMax)) : 0;
    const span = Math.max(1, xMax - xMin);
    const bucketSize = Math.max(1, Math.ceil(span / 70));

    let backlogOverflow = 0;
    if (showBacklog) {
      for (const [k, v] of Object.entries(daysMap)) {
        if (Number(k) < xMin) backlogOverflow += Number(v || 0);
      }
    }

    const columns: BarColumn[] = [];
    let total = 0;
    for (let d = xMin; d <= xMax; d += bucketSize) {
      const end = Math.min(xMax + 1, d + bucketSize);
      let count = d === xMin ? backlogOverflow : 0;
      for (let sub = d; sub < end; sub++) count += Number(daysMap[String(sub)] || 0);
      total += count;
      const tPos = (d - xMin) / Math.max(1, xMax - xMin);
      const color = interpolateGreens(0.7 - tPos * 0.4);
      const dayDesc =
        bucketSize === 1
          ? d < 0
            ? t('逾期 {0} 天', Math.abs(d))
            : d === 0
              ? t('今天')
              : t('{0} 天后', d)
          : `${d}..${end - 1}`;
      columns.push({
        x0: d,
        x1: end,
        segments: [{ value: count, color }],
        tooltip: cum => [dayDesc, t('{0} 次复习', fmtInt(count)), t('累计：{0}', fmtInt(cum))],
      });
    }

    const tomorrow = Number(daysMap['1'] || 0);
    host.replaceChildren(renderHistogramSvg(t('预测'), columns, { domainX: [xMin, xMax + 1], cumulative: true }));
    footer.replaceChildren(
      renderSummaryTable([
        [t('总计'), t('{0} 次复习', fmtInt(total))],
        [t('平均'), t('{0} 次复习/天', fmtInt(Math.round(total / Math.max(1, xMax - xMin))))],
        [t('明天到期'), t('{0} 次复习', fmtInt(tomorrow))],
        [t('每日工作量'), t('{0} 次复习/天', fmtInt(dailyLoad))],
      ]),
    );
  };
  draw();
  return card;
}

export function renderCalendarCard(calendar: Record<string, number>, unitLabel = t('次复习')): HTMLElement {
  const { card, body } = makeCard(t('日程表'));
  const keys = Object.keys(calendar).sort();
  const currentYear = new Date().getFullYear();
  const minYear = keys.length ? Math.min(currentYear, Number(keys[0]!.slice(0, 4)) || currentYear) : currentYear;
  const maxYear = keys.length
    ? Math.max(currentYear, Number(keys[keys.length - 1]!.slice(0, 4)) || currentYear)
    : currentYear;
  let year = currentYear;
  let firstDayOfWeek = 0;

  const nav = el('div', '', 'stats-calendar-nav');
  const prevBtn = el('button', '◀', 'stats-icon-btn');
  prevBtn.type = 'button';
  const yearLabel = el('span', String(year), 'stats-calendar-year');
  const nextBtn = el('button', '▶', 'stats-icon-btn');
  nextBtn.type = 'button';
  nav.append(prevBtn, yearLabel, nextBtn);

  const host = el('div', '', 'stats-svg-host');
  body.append(nav, host);

  const draw = () => {
    yearLabel.textContent = String(year);
    prevBtn.disabled = year <= minYear;
    nextBtn.disabled = year >= maxYear;

    const jan1 = new Date(year, 0, 1);
    const dec31 = new Date(year, 11, 31);
    const startOffset = (jan1.getDay() - firstDayOfWeek + 7) % 7;
    const daysInYear = Math.round((dec31.getTime() - jan1.getTime()) / 86400000) + 1;

    let maxCount = 0;
    for (const [k, v] of Object.entries(calendar)) {
      if (k.startsWith(`${year}-`) && v > maxCount) maxCount = v;
    }

    const cellSize = 9,
      cellGap = 2,
      step = cellSize + cellGap;
    const marginLeft = 36,
      marginRight = 12,
      marginTop = 8,
      marginBottom = 8;
    const weeks = Math.ceil((startOffset + daysInYear) / 7);
    const width = marginLeft + weeks * step + marginRight;
    const height = marginTop + 7 * step + marginBottom;
    const svg = svgEl('svg', {
      viewBox: `0 0 ${width} ${height}`,
      class: 'anki-graph-svg',
      role: 'img',
      'aria-label': t('日程表'),
    });

    const weekdayNames = [t('日'), t('一'), t('二'), t('三'), t('四'), t('五'), t('六')];
    for (let row = 0; row < 7; row++) {
      const wd = (firstDayOfWeek + row) % 7;
      const label = svgEl(
        'text',
        {
          x: marginLeft - 6,
          y: marginTop + row * step + cellSize - 1,
          'text-anchor': 'end',
          fill: 'var(--text-muted)',
          'font-size': 8.5,
          class: 'stats-cal-wd',
        },
        weekdayNames[wd]!,
      );
      label.addEventListener('click', () => {
        firstDayOfWeek = wd;
        draw();
      });
      svg.append(label);
    }

    const todayStr = new Date().toISOString().slice(0, 10);
    const isDark = !document.documentElement.classList.contains('theme-light');
    const emptyFill = isDark ? '#333333' : '#e4e6eb';

    for (let dayIdx = 0; dayIdx < daysInYear; dayIdx++) {
      const d = new Date(year, 0, 1 + dayIdx);
      const dateStr = `${year}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const count = Number(calendar[dateStr] || 0);
      const col = Math.floor((startOffset + dayIdx) / 7);
      const row = (startOffset + dayIdx) % 7;
      const ratio = maxCount > 0 && count > 0 ? Math.sqrt(count / maxCount) : 0;
      const fill = count > 0 ? interpolateBlues(0.22 + ratio * (isDark ? 0.62 : 0.78)) : emptyFill;
      const rect = svgEl('rect', {
        x: marginLeft + col * step,
        y: marginTop + row * step,
        width: cellSize,
        height: cellSize,
        rx: 1.5,
        fill,
        class: count > 0 ? 'stats-cal-cell is-active' : 'stats-cal-cell',
      });
      if (dateStr <= todayStr || count > 0) {
        rect.addEventListener('mousemove', ev =>
          showStatsTooltip(ev, [dateStr, `${fmtInt(count)} ${unitLabel}`], host),
        );
        rect.addEventListener('mouseleave', hideStatsTooltip);
      }
      svg.append(rect);
    }
    host.replaceChildren(svg);
  };
  prevBtn.onclick = () => {
    if (year > minYear) {
      year--;
      draw();
    }
  };
  nextBtn.onclick = () => {
    if (year < maxYear) {
      year++;
      draw();
    }
  };
  draw();
  return card;
}

export function renderReviewsCard(reviews: any, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(t('复习'), t('已经回答的问题的数量。'));
  let byTime = false;
  let range: '1m' | '3m' | '1y' | 'all' = '1y';

  const controls = el('div', '', 'stats-controls-row');
  controls.append(
    makeCheckbox(t('用时'), byTime, checked => {
      byTime = checked;
      draw();
    }),
  );
  const rangeOpts: Array<{ value: '1m' | '3m' | '1y' | 'all'; label: string }> = [
    { value: '1m', label: t('1 个月') },
    { value: '3m', label: t('3 个月') },
    { value: '1y', label: t('1 年') },
  ];
  if (span === 'all') rangeOpts.push({ value: 'all', label: t('全部时间') });
  controls.append(
    makeRadioGroup(rangeOpts, range, val => {
      range = val;
      draw();
    }),
  );

  const host = el('div', '', 'stats-full');
  const footer = el('div', '', '');
  body.append(controls, host, footer);

  const draw = () => {
    const source: Record<string, { learn: number; relearn: number; young: number; mature: number }> = byTime
      ? reviews?.time || {}
      : reviews?.count || {};
    const keys = Object.keys(source)
      .map(Number)
      .filter(n => Number.isFinite(n) && n <= 0);
    const earliest = keys.length ? Math.min(...keys) : -30;
    const spanDays =
      range === '1m' ? 30 : range === '3m' ? 90 : range === '1y' ? 365 : Math.max(30, Math.abs(earliest) + 1);
    const startDay = -(spanDays - 1);
    const bucketSize = Math.max(1, Math.ceil(spanDays / 70));

    let studiedDays = 0;
    for (let d = startDay; d <= 0; d++) {
      const row = source[String(d)];
      if (row && row.learn + row.relearn + row.young + row.mature > 0) studiedDays++;
    }

    const columns: BarColumn[] = [];
    let total = 0;
    for (let d = startDay; d <= 0; d += bucketSize) {
      const end = Math.min(1, d + bucketSize);
      let learn = 0,
        relearn = 0,
        young = 0,
        mature = 0;
      for (let sub = d; sub < end; sub++) {
        const row = source[String(sub)];
        if (!row) continue;
        learn += row.learn;
        relearn += row.relearn;
        young += row.young;
        mature += row.mature;
      }
      const scale = byTime ? 1 / 60000 : 1;
      learn *= scale;
      relearn *= scale;
      young *= scale;
      mature *= scale;
      const sum = learn + relearn + young + mature;
      total += sum;
      const unit = byTime ? t('分钟') : t('次');
      const dayDesc = bucketSize === 1 ? (d === 0 ? t('今天') : t('{0} 天前', Math.abs(d))) : `${d}..${end - 1}`;
      columns.push({
        x0: d,
        x1: end,
        segments: [
          { value: mature, color: '#31a354' },
          { value: young, color: '#74c476' },
          { value: relearn, color: '#f46d43' },
          { value: learn, color: '#fdae61' },
        ],
        tooltip: cum => [
          dayDesc,
          `${t('总计')}：${fmtNum(sum, byTime ? 1 : 0)} ${unit}`,
          `${t('已熟练')} ${fmtNum(mature, byTime ? 1 : 0)} · ${t('欠熟练')} ${fmtNum(young, byTime ? 1 : 0)} · ${t('学习中')} ${fmtNum(learn, byTime ? 1 : 0)} · ${t('重学中')} ${fmtNum(relearn, byTime ? 1 : 0)}`,
          t('累计：{0}', fmtNum(cum, byTime ? 1 : 0)),
        ],
      });
    }

    host.replaceChildren(renderHistogramSvg(t('复习'), columns, { domainX: [startDay, 1], cumulative: true }));
    const studyPct = spanDays ? (studiedDays / spanDays) * 100 : 0;
    const avgAll = total / Math.max(1, spanDays);
    const avgStudied = studiedDays ? total / studiedDays : 0;
    footer.replaceChildren(
      renderSummaryTable([
        [t('学习天数'), `${fmtInt(studiedDays)}/${fmtInt(spanDays)} (${fmtNum(studyPct, 2)}%)`],
        [t('总计'), byTime ? fmtMinutes(total * 60000) : t('{0} 次复习', fmtInt(total))],
        [
          t('平均值（包含未学习天数）'),
          byTime ? t('{0} 分钟/天', fmtNum(avgAll, 1)) : t('{0} 次复习/天', fmtInt(Math.round(avgAll))),
        ],
        [
          t('平均值（只计实际学习天数）'),
          byTime ? t('{0} 分钟/天', fmtNum(avgStudied, 1)) : t('{0} 次复习/天', fmtInt(Math.round(avgStudied))),
        ],
      ]),
    );
  };
  draw();
  return card;
}

export function renderAddedCard(addedDays: any, span: 'year' | 'all'): HTMLElement {
  const { card, body } = makeCard(t('新增'), t('新增的卡片数量。'));
  const daysMap: Record<string, number> = addedDays?.days || {};
  let range: '1m' | '3m' | '1y' | 'all' = '1y';
  const controls = makeRadioGroup(
    [
      { value: '1m', label: t('1 个月') },
      { value: '3m', label: t('3 个月') },
      { value: '1y', label: t('1 年') },
      { value: 'all', label: t('全部时间') },
    ],
    range,
    val => {
      range = val;
      draw();
    },
  );
  const host = el('div', '', 'stats-full');
  const footer = el('div', '', '');
  body.append(controls, host, footer);

  const draw = () => {
    const keys = Object.keys(daysMap)
      .map(Number)
      .filter(n => Number.isFinite(n) && n <= 0);
    const earliest = keys.length ? Math.min(...keys) : -30;
    const spanDays =
      range === '1m' ? 30 : range === '3m' ? 90 : range === '1y' ? 365 : Math.max(30, Math.abs(earliest) + 1);
    const startDay = -(spanDays - 1);
    const bucketSize = Math.max(1, Math.ceil(spanDays / 70));

    const columns: BarColumn[] = [];
    let total = 0;
    for (let d = startDay; d <= 0; d += bucketSize) {
      const end = Math.min(1, d + bucketSize);
      let count = 0;
      for (let sub = d; sub < end; sub++) count += Number(daysMap[String(sub)] || 0);
      total += count;
      const dayDesc = bucketSize === 1 ? (d === 0 ? t('今天') : t('{0} 天前', Math.abs(d))) : `${d}..${end - 1}`;
      columns.push({
        x0: d,
        x1: end,
        segments: [{ value: count, color: '#4292c6' }],
        tooltip: cum => [dayDesc, t('{0} 张卡片', fmtInt(count)), t('累计：{0}', fmtInt(cum))],
      });
    }
    host.replaceChildren(renderHistogramSvg(t('新增'), columns, { domainX: [startDay, 1], cumulative: true }));
    footer.replaceChildren(
      renderSummaryTable([
        [t('总计'), t('{0} 张卡片', fmtInt(total))],
        [t('平均'), t('{0} 张/天', fmtInt(Math.round(total / Math.max(1, spanDays))))],
      ]),
    );
  };
  void span;
  draw();
  return card;
}
