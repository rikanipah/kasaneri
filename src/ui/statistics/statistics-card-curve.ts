/** 历史评价按游标追加。时间范围、抽样与裁剪只影响图形。 */
import { t } from '../../core/i18n';
import type { CardInfoPayload } from '../../core/model';
import type { CardInfoHost } from './statistics-card';
import { plot } from './statistics-curve-plot';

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
  const simulation = data.simulation;
  if (simulation?.length) {
    const demo = host.el('details', '', 'stats-curve-demo');
    demo.append(
      host.el('summary', t('复习算法演示')),
      host.el('p', t('模拟复习 · 使用当前模型，示例中的评价不计入历史。'), 'preference-hint'),
    );
    const end = simulation[0].until;
    plot(demo, {
      rows: simulation,
      start: 0,
      end,
      target: data.settings.desiredRetention,
      now: end,
      prediction: [],
      last: null,
      stability: null,
      demo: true,
    });
    section.append(demo);
  }

  const now = data.forecastAt;
  const forecast =
    data.memoryGap !== 'missing-fast' && data.retrievability !== null
      ? data.curvePreview?.length
        ? data.curvePreview
        : data.curve
      : [];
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
    const prediction = days ? forecast.filter(p => p.days <= days / 2) : forecast;
    const end = Math.max(now + (prediction.at(-1)?.days ?? 0) * 86400000, rows[0]?.at ?? 0);
    const visible = rows.filter(row => Math.max(row.at, row.until) >= start);
    if (visible.length || prediction.length)
      plot(chart, {
        rows: visible,
        start,
        end,
        target: data.settings.desiredRetention,
        now,
        prediction,
        stability: data.state?.stability ?? null,
        last: data.state?.lastReviewAt != null ? new Date(data.state.lastReviewAt).getTime() : null,
      });
    else chart.append(host.el('p', t('这段时间没有评价。'), 'preference-hint'));
    if (!prediction.length)
      chart.append(
        host.el(
          'p',
          data.memoryGap === 'missing-fast'
            ? t('已学卡缺少记忆状态，记忆预测不可用。')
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
