/** 时间序列类统计卡片：今天、预测、日程表、复习与新增。 */
import { t } from '../../core/i18n';
import type { AddedDaysData, FutureDueData, ReviewsData, TodayDetail } from '../../core/model';
import {
  el,
  fmtInt,
  fmtMinutes,
  fmtNum,
  interpolateGreens,
  makeCard,
  makeCheckbox,
  makeRadioGroup,
  renderHistogramSvg,
  renderSummaryTable,
  type BarColumn,
} from './statistics-svg';
export { hideStatsTooltip, makeCard, renderSummaryTable } from './statistics-svg';
export {
  renderAnswerButtonsCard,
  renderCardCountsCard,
  renderDifficultyCard,
  renderHourlyCard,
  renderIntervalDistributionCard,
  renderRetrievabilityCard,
  renderTodoCountsCard,
  renderTrueRetentionCard,
} from './statistics-distributions';

export function renderTodayCard(today: TodayDetail): HTMLElement {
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
      today.missingTime
        ? (today.missingCount ?? count) < count
          ? t(
              '今日评价 {0} 次，其中 {1} 次记录了用时，共 {2}',
              fmtInt(count),
              fmtInt(count - (today.missingCount ?? 0)),
              fmtMinutes(today.answerMillis),
            )
          : t('今日评价 {0} 次，耗时不可用', fmtInt(count))
        : t(
            '今日评价 {0} 次，用时 {1}（平均 {2} 秒/次）',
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
        '答对率：{0}%（学习 {1} · 复习 {2} · 重学 {3} · 筛选复习 {4}）',
        fmtNum(correctRate, 1),
        fmtInt(Number(today.learnCount || 0)),
        fmtInt(Number(today.reviewCount || 0)),
        fmtInt(Number(today.relearnCount || 0)),
        fmtInt(today.filteredCount),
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

export function renderReadingTodayCard(today: {
  actionCount?: number;
  readCount?: number;
  laterCount?: number;
  soonCount?: number;
  doneCount?: number;
}): HTMLElement {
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
        '今日处理了 {0} 次待办（读完 {1} · 稍后 {2} · 完成 {3}）',
        fmtInt(count),
        fmtInt(Number(today.readCount || 0)),
        fmtInt(Number(today.laterCount || 0)),
        fmtInt(Number(today.doneCount || 0)),
      ),
    ),
  );
  body.append(lines);
  return card;
}

export function renderFutureDueCard(futureDue: FutureDueData): HTMLElement {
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
    const maxKey = allKeys.reduce((max, day) => Math.max(max, day), 31);
    const xMax = range === '1m' ? 31 : range === '3m' ? 90 : range === '1y' ? 365 : maxKey;
    const backlog = allKeys.reduce((sum, day) => (day < 0 ? sum + daysMap[day] : sum), 0);
    const today = daysMap[0] || 0;
    const oldest = showBacklog ? allKeys.reduce((min, day) => (daysMap[day] ? Math.min(min, day) : min), 0) : 0;
    // Group on each side of today independently. Empty dates retain their place.
    const bucketSize = Math.ceil((xMax - oldest) / 90);
    const columns: BarColumn[] = [];
    const bins = new Map<number, number>();
    const bin = (day: number) => Math.sign(day) * Math.ceil(Math.abs(day) / bucketSize);
    for (const day of allKeys) {
      if (day < oldest || day > xMax) continue;
      const i = bin(day);
      bins.set(i, (bins.get(i) || 0) + daysMap[day]);
    }
    let total = 0;
    for (let i = bin(oldest); i <= bin(xMax); i++) {
      const count = bins.get(i) || 0;
      const near = (Math.abs(i) - 1) * bucketSize + 1;
      const far = Math.min(Math.abs(i) * bucketSize, i < 0 ? -oldest : xMax);
      if (i > 0) total += count;
      const label =
        i < 0
          ? near === far
            ? t('{0} 天前', near)
            : t('{0}–{1} 天前', near, far)
          : i > 0
            ? near === far
              ? t('{0} 天后', near)
              : t('{0}–{1} 天后', near, far)
            : t('今天');
      const color =
        i < 0 ? 'var(--stats-overdue)' : i === 0 ? 'var(--stats-today)' : interpolateGreens(0.7 - (near / xMax) * 0.4);
      columns.push({
        x0: i - 0.5,
        x1: i + 0.5,
        segments: [{ value: count, color }],
        tooltip: cum => [label, t('{0} 次复习', fmtInt(count)), t('累计：{0}', fmtInt(cum))],
      });
    }
    const tomorrow = Number(daysMap['1'] || 0);
    host.replaceChildren(
      renderHistogramSvg(t('预测'), columns, {
        domainX: [bin(oldest) - 0.5, bin(xMax) + 0.5],
        cumulative: true,
        xFormat: i => (i === 0 ? t('今天') : fmtInt(Math.max(oldest, Math.min(xMax, i * bucketSize)))),
      }),
    );
    footer.replaceChildren(
      renderSummaryTable([
        [t('历史积压'), t('{0} 次复习', fmtInt(backlog))],
        [t('今天到期'), t('{0} 次复习', fmtInt(today))],
        [t('未来到期'), t('{0} 次复习', fmtInt(total))],
        [t('平均'), t('{0} 次复习/天', fmtNum(total / xMax, 2))],
        [t('明天到期'), t('{0} 次复习', fmtInt(tomorrow))],
        [t('每日工作量'), t('{0} 次复习/天', fmtInt(dailyLoad))],
      ]),
    );
  };
  draw();
  return card;
}

export { renderCalendarCard } from './statistics-calendar';

export function renderReviewsCard(reviews: ReviewsData, span: 'year' | 'all'): HTMLElement {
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
  const legend = el('div', '', 'stats-review-legend');
  for (const [key, label] of [
    ['learn', t('学习中')],
    ['relearn', t('重学中')],
    ['young', t('欠熟练')],
    ['mature', t('已熟练')],
    ['filtered', t('筛选复习')],
  ] as const) {
    const item = el('span', label);
    const dot = el('i', '', 'stats-swatch');
    dot.style.background = 'var(--stats-' + key + ')';
    item.prepend(dot);
    legend.append(item);
  }
  body.append(controls, host, legend, footer);

  const draw = () => {
    legend.hidden = false;
    const source: ReviewsData['count'] = byTime ? reviews?.time || {} : reviews?.count || {};
    const keys = Object.keys(source)
      .map(Number)
      .filter(n => Number.isFinite(n) && n <= 0);
    const earliest = keys.length ? Math.min(...keys) : -30;
    const spanDays =
      range === '1m' ? 30 : range === '3m' ? 90 : range === '1y' ? 365 : Math.max(30, Math.abs(earliest) + 1);
    const startDay = -(spanDays - 1);
    const bucketSize = Math.max(1, Math.ceil(spanDays / 70));

    let studiedDays = 0,
      missing = 0,
      answers = 0;
    for (let d = startDay; d <= 0; d++) {
      const row = reviews.count[String(d)];
      if (!row) continue;
      const count = row.learn + row.relearn + row.young + row.mature + row.filtered;
      if (count > 0) studiedDays++;
      answers += count;
      const times = source[String(d)];
      if (byTime && times?.missingTime) missing += times.missingCount ?? count;
    }
    if (missing && missing >= answers) {
      legend.hidden = true;
      host.replaceChildren(el('p', t('所选时段没有耗时记录。')));
      footer.replaceChildren();
      return;
    }

    const columns: BarColumn[] = [];
    let total = 0;
    for (let d = startDay; d <= 0; d += bucketSize) {
      const end = Math.min(1, d + bucketSize);
      let filtered = 0,
        learn = 0,
        relearn = 0,
        young = 0,
        mature = 0;
      for (let sub = d; sub < end; sub++) {
        const row = source[String(sub)];
        if (!row) continue;
        filtered += row.filtered;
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
      filtered *= scale;
      const sum = filtered + learn + relearn + young + mature;
      total += sum;
      const unit = byTime ? t('分钟') : t('次');
      const dayDesc =
        bucketSize === 1 ? (d === 0 ? t('今天') : t('{0} 天前', Math.abs(d))) : t('{0}–{1} 天前', 1 - end, -d);
      columns.push({
        x0: d,
        x1: end,
        segments: [
          { value: filtered, color: 'var(--stats-filtered)' },
          { value: mature, color: 'var(--stats-mature)' },
          { value: young, color: 'var(--stats-young)' },
          { value: relearn, color: 'var(--stats-relearn)' },
          { value: learn, color: 'var(--stats-learn)' },
        ],
        tooltip: cum => [
          dayDesc,
          `${t('总计')}：${fmtNum(sum, byTime ? 1 : 0)} ${unit}`,
          `${t('已熟练')} ${fmtNum(mature, byTime ? 1 : 0)} · ${t('欠熟练')} ${fmtNum(young, byTime ? 1 : 0)} · ${t('学习中')} ${fmtNum(learn, byTime ? 1 : 0)} · ${t('重学中')} ${fmtNum(relearn, byTime ? 1 : 0)}`,
          `${t('筛选复习')} ${fmtNum(filtered, byTime ? 1 : 0)}`,
          t('累计：{0}', fmtNum(cum, byTime ? 1 : 0)),
        ],
      });
    }

    host.replaceChildren(renderHistogramSvg(t('复习'), columns, { domainX: [startDay, 1], cumulative: true }));
    const studyPct = spanDays ? (studiedDays / spanDays) * 100 : 0;
    const avgAll = total / Math.max(1, spanDays);
    const avgStudied = studiedDays ? total / studiedDays : 0;
    footer.replaceChildren(
      ...(missing ? [el('p', t('以下用时仅统计有记录的评价，另有 {0} 次缺少耗时。', fmtInt(missing)))] : []),
      renderSummaryTable([
        [t('学习天数'), `${fmtInt(studiedDays)}/${fmtInt(spanDays)} (${fmtNum(studyPct, 2)}%)`],
        [t('总计'), byTime ? fmtMinutes(total * 60000) : t('{0} 次复习', fmtInt(total))],
        [
          t('平均值（包含未学习天数）'),
          byTime ? t('{0} 分钟/天', fmtNum(avgAll, 1)) : t('{0} 次复习/天', fmtNum(avgAll, 2)),
        ],
        [
          t('平均值（只计实际学习天数）'),
          !studiedDays
            ? t('不可用')
            : byTime
              ? t('{0} 分钟/天', fmtNum(avgStudied, 1))
              : t('{0} 次复习/天', fmtNum(avgStudied, 2)),
        ],
      ]),
    );
  };
  draw();
  return card;
}

export function renderAddedCard(addedDays: AddedDaysData, span: 'year' | 'all'): HTMLElement {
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
      const dayDesc =
        bucketSize === 1 ? (d === 0 ? t('今天') : t('{0} 天前', Math.abs(d))) : t('{0}–{1} 天前', 1 - end, -d);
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
        [t('平均'), t('{0} 张/天', fmtNum(total / Math.max(1, spanDays), 2))],
      ]),
    );
  };
  void span;
  draw();
  return card;
}
