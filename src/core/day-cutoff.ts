/** 存储值是固定 UTC 小时。选项按当前所在地显示，偏移分钟不参与排程。 */
export function cutoffOptions(offset = new Date().getTimezoneOffset()): [string, string][] {
  return Array.from({ length: 24 }, (_, hour): [string, string] => {
    const minutes = (hour * 60 - offset + 1440) % 1440;
    const label = [Math.floor(minutes / 60), minutes % 60].map(n => String(n).padStart(2, '0')).join(':');
    return [String(hour), label];
  }).sort((a, b) => a[1].localeCompare(b[1]));
}

export function cutoffLabel(hour: number): string {
  return cutoffOptions().find(([value]) => Number(value) === hour)?.[1] ?? '';
}
