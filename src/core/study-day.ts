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
