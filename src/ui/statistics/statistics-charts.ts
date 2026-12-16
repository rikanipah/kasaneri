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
        ? t('今日评价 {0} 次，耗时不可用', fmtInt(count))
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
    const bucketSize = Math.ceil(xMax / 70);
    const backlog = allKeys.reduce((sum, d) => (d < 0 ? sum + daysMap[d] : sum), 0);
    const today = daysMap[0] || 0;
    const xMin = showBacklog && backlog ? -bucketSize : 0;
    const columns: BarColumn[] = [];
    const add = (x0: number, x1: number, count: number, color: string, label: string) =>
      columns.push({
        x0,
        x1,
        segments: [{ value: count, color }],
        tooltip: cum => [label, t('{0} 次复习', fmtInt(count)), t('累计：{0}', fmtInt(cum))],
      });
    if (xMin < 0) add(xMin, 0, backlog, '#d48b52', t('历史积压'));
    add(0, 1, today, '#5595ce', t('今天'));
    const bins = new Array<number>(Math.ceil(xMax / bucketSize)).fill(0);
    for (const day of allKeys) if (day > 0 && day <= xMax) bins[Math.floor((day - 1) / bucketSize)] += daysMap[day];
    const total = bins.reduce((sum, value) => sum + value, 0);
    bins.forEach((count, i) => {
      const day = 1 + i * bucketSize;
      const end = Math.min(day + bucketSize, xMax + 1);
      add(
        day,
        end,
        count,
        interpolateGreens(0.7 - (day / xMax) * 0.4),
        end === day + 1 ? t('{0} 天后', day) : t('{0}–{1} 天后', day, end - 1),
      );
    });

    const tomorrow = Number(daysMap['1'] || 0);
    host.replaceChildren(renderHistogramSvg(t('预测'), columns, { domainX: [xMin, xMax + 1], cumulative: true }));
    footer.replaceChildren(
      renderSummaryTable([
        [t('历史积压'), t('{0} 次复习', fmtInt(backlog))],
        [t('今天到期'), t('{0} 次复习', fmtInt(today))],
        [t('未来到期'), t('{0} 次复习', fmtInt(total))],
        [t('平均'), t('{0} 次复习/天', fmtInt(Math.round(total / xMax)))],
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
  body.append(controls, host, footer);

  const draw = () => {
    const source: ReviewsData['count'] = byTime ? reviews?.time || {} : reviews?.count || {};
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
      if (byTime && source[String(d)]?.missingTime) {
        host.replaceChildren(el('p', t('所选时段有评价缺少耗时记录，无法计算总用时。')));
        footer.replaceChildren();
        return;
      }
      const row = reviews.count[String(d)];
      if (row && row.learn + row.relearn + row.young + row.mature + row.filtered > 0) studiedDays++;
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
      const dayDesc = bucketSize === 1 ? (d === 0 ? t('今天') : t('{0} 天前', Math.abs(d))) : `${d}..${end - 1}`;
      columns.push({
        x0: d,
        x1: end,
        segments: [
          { value: filtered, color: '#807dba' },
          { value: mature, color: '#31a354' },
          { value: young, color: '#74c476' },
          { value: relearn, color: '#f46d43' },
          { value: learn, color: '#fdae61' },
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
      renderSummaryTable([
        [t('学习天数'), `${fmtInt(studiedDays)}/${fmtInt(spanDays)} (${fmtNum(studyPct, 2)}%)`],
        [t('总计'), byTime ? fmtMinutes(total * 60000) : t('{0} 次复习', fmtInt(total))],
        [
          t('平均值（包含未学习天数）'),
          byTime ? t('{0} 分钟/天', fmtNum(avgAll, 1)) : t('{0} 次复习/天', fmtInt(Math.round(avgAll))),
        ],
        [
          t('平均值（只计实际学习天数）'),
          !studiedDays
            ? t('不可用')
            : byTime
              ? t('{0} 分钟/天', fmtNum(avgStudied, 1))
              : t('{0} 次复习/天', fmtInt(Math.round(avgStudied))),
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
