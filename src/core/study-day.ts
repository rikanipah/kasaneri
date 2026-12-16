/** 本地学习日边界及按日历推算的间隔。 */
export function dayStartMs(now: number, hour: number): number {
  const date = new Date(now);
  date.setHours(hour, 0, 0, 0);
  if (date.getTime() > now) {
    date.setDate(date.getDate() - 1);
    date.setHours(hour, 0, 0, 0);
  }
  return date.getTime();
}

export function offsetStudyDayStart(now: number, hour: number, days: number): number {
  const date = new Date(dayStartMs(now, hour));
  date.setDate(date.getDate() + days);

  return date.setHours(hour, 0, 0, 0);
}

export function nextDayStartMs(now: number, hour: number): number {
  return offsetStudyDayStart(now, hour, 1);
}

export function studyDayInterval(from: number, to: number, hour: number): number {
  const start = new Date(dayStartMs(from, hour)),
    end = new Date(dayStartMs(to, hour));
  return (
    (Date.UTC(end.getFullYear(), end.getMonth(), end.getDate()) -
      Date.UTC(start.getFullYear(), start.getMonth(), start.getDate())) /
    86400000
  );
}

export function scheduledIntervalDays(
  state: {
    finalIntervalDays?: number;
    scheduledDays?: number;
    state?: number;
    dayLearning?: number;
    lastReviewAt?: string | Date | null;
    dueAt?: string | Date | null;
  },
  queueDueAt: number,
  hour: number,
): number {
  if (typeof state.finalIntervalDays === 'number' && Number.isFinite(state.finalIntervalDays))
    return state.finalIntervalDays;
  const last = state.lastReviewAt instanceof Date ? state.lastReviewAt.getTime() : Date.parse(state.lastReviewAt ?? '');
  const scheduled = state.dueAt instanceof Date ? state.dueAt.getTime() : Date.parse(state.dueAt ?? '');

  const dueAt = Number.isFinite(scheduled) ? scheduled : queueDueAt;
  if (Number.isFinite(last) && Number.isFinite(dueAt)) {
    const interday =
      state.dayLearning === 1 ||
      (state.dayLearning === undefined &&
        (state.state === 1 || state.state === 3) &&
        dueAt >= nextDayStartMs(last, hour));
    return state.state === 2 || interday ? studyDayInterval(last, dueAt, hour) : (dueAt - last) / 86400000;
  }
  const original = Number(state.scheduledDays ?? 0);
  return Number.isFinite(original) ? original : 0;
}

/** 严格校验公历日期，避免把无效月日顺延到下个月。 */
export function validStudyDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
  const date = new Date(value + 'T00:00:00Z');
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

/** 训练与回放的学习日起点。数字时间戳保持原义，数字时区为 UTC 以东分钟。 */
export function studyHistoryCutoff(
  value: string | number | null | undefined,
  hour: number,
  timezone?: string | number,
): number {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  const day = typeof value === 'string' ? value.trim() : '';
  if (!validStudyDate(day) || !Number.isInteger(hour) || hour < 0 || hour > 23) return 0;
  const clock = day + 'T' + String(hour).padStart(2, '0') + ':00:00';
  if (timezone === undefined) return Date.parse(clock);
  const target = Date.parse(clock + 'Z');
  if (typeof timezone === 'number') return target - timezone * 60_000;
  const formatter = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  function wallTime(ms: number) {
    const fields = Object.fromEntries(formatter.formatToParts(ms).map(part => [part.type, Number(part.value)]));
    return Date.UTC(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute);
  }
  // 先按前一日偏移求解。重叠时选较早瞬间，跳过的本地时刻按跳变时长顺延，与 Date 一致。
  const previous = target - 86400000;
  const candidate = target - (wallTime(previous) - previous);
  const difference = wallTime(candidate) - target;
  if (!difference) return candidate;
  const adjusted = candidate - difference;
  return wallTime(adjusted) === target ? adjusted : candidate;
}
