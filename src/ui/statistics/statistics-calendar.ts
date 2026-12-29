/** 年度日历按学习日和系统区域的周起点排列。 */
import { t, getLocale } from '../../core/i18n';
import {
  el,
  fmtInt,
  hideStatsTooltip,
  onStatsLeave,
  interpolateBlues,
  makeCard,
  showStatsTooltip,
  svgEl,
} from './statistics-svg';

function localWeekStart() {
  const locale = new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale) as Intl.Locale & {
    getWeekInfo?: () => { firstDay: number };
    weekInfo?: { firstDay: number };
  };
  return (locale.getWeekInfo?.()?.firstDay ?? locale.weekInfo?.firstDay ?? 1) % 7;
}

export function renderCalendarCard(calendar: Record<string, number>, unitLabel: string, todayStr: string): HTMLElement {
  const { card, body } = makeCard(t('日程表'));
  const keys = Object.keys(calendar).sort();
  const currentYear = Number(todayStr.slice(0, 4));
  const minYear = keys.length ? Math.min(currentYear, Number(keys[0]!.slice(0, 4)) || currentYear) : currentYear;
  const maxYear = keys.length
    ? Math.max(currentYear, Number(keys[keys.length - 1]!.slice(0, 4)) || currentYear)
    : currentYear;
  let year = currentYear;
  let firstDayOfWeek = localWeekStart();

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
    hideStatsTooltip();
    yearLabel.textContent = String(year);
    prevBtn.disabled = year <= minYear;
    nextBtn.disabled = year >= maxYear;

    const jan1 = new Date(Date.UTC(year, 0, 1));
    const dec31 = new Date(Date.UTC(year, 11, 31));
    const startOffset = (jan1.getUTCDay() - firstDayOfWeek + 7) % 7;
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

    const weekdayFmt = new Intl.DateTimeFormat(getLocale(), { weekday: 'long' });
    const longWeekdays = Array.from({ length: 7 }, (_, i) => weekdayFmt.format(new Date(2024, 0, 7 + i)));
    const delegateEvents = typeof SVGElement !== 'undefined';
    const dayLines = delegateEvents ? new Map<string, string[]>() : null;
    const jan1Dow = jan1.getUTCDay();

    for (let dayIdx = 0; dayIdx < daysInYear; dayIdx++) {
      const d = new Date(Date.UTC(year, 0, 1 + dayIdx));
      const dateStr = `${year}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
      const count = Number(calendar[dateStr] || 0);
      const col = Math.floor((startOffset + dayIdx) / 7);
      const row = (startOffset + dayIdx) % 7;
      const ratio = maxCount > 0 && count > 0 ? Math.sqrt(count / maxCount) : 0;
      const fill =
        count > 0
          ? `color-mix(in srgb, ${interpolateBlues(0.22 + ratio * 0.62)} 61%, light-dark(#b7e4fc,#b5e1ff))`
          : 'var(--stats-empty)';
      const rect = svgEl('rect', {
        x: marginLeft + col * step,
        y: marginTop + row * step,
        width: cellSize,
        height: cellSize,
        rx: 1.5,
        'data-day': dateStr,
        fill,
        class: count > 0 ? 'stats-cal-cell is-active' : 'stats-cal-cell',
      });
      const lines = [dateStr + ' · ' + longWeekdays[(jan1Dow + dayIdx) % 7]!, `${fmtInt(count)} ${unitLabel}`];
      if (dateStr > todayStr) lines.push(t('尚未到来'));
      rect.setAttribute('aria-label', lines.join(', '));
      if (dayLines) {
        dayLines.set(dateStr, lines);
      } else {
        const show = (ev: MouseEvent) => showStatsTooltip(ev, lines, host);
        rect.addEventListener('mousemove', show);
        rect.addEventListener('click', show);
        onStatsLeave(rect);
      }
      svg.append(rect);
    }
    if (dayLines) {
      const showDelegated = (ev: MouseEvent) => {
        const day = (ev.target as Element | null)?.getAttribute?.('data-day');
        const lines = day ? dayLines.get(day) : undefined;
        if (lines) showStatsTooltip(ev, lines, host);
        else hideStatsTooltip();
      };
      svg.addEventListener('mousemove', showDelegated);
      svg.addEventListener('click', showDelegated);
      onStatsLeave(svg);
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

/** 基于统一学习日标签偏移，避免使用设备所在地日期。 */
export function dayKey(today: string, offset: number): string {
  const time = new Date(today + 'T00:00:00Z');
  time.setUTCDate(time.getUTCDate() + offset);
  return time.toISOString().slice(0, 10);
}
