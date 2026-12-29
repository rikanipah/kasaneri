/** 根据快照日期和保留策略选出可清理的快照（优先走 Rust 核心 kn-sync）。 */
import { getRustCore } from './rust-core';

export const SNAPSHOT_PREFIX = 'Kasaneri-快照-';
const snapshotName =
  /^(?:Kasaneri|Leafloop|IncrementalReading)-快照-(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z)(?:-[A-Za-z0-9]+)?$/u;

export function isSnapshotName(name: string): boolean {
  return snapshotName.test(name);
}

function snapshotTime(name: string) {
  const stamp = snapshotName.exec(name)?.[1];
  if (!stamp) return NaN;
  const iso = stamp.slice(0, 11) + stamp.slice(11, 19).replaceAll('-', ':') + '.' + stamp.slice(20);
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString() === iso ? time : NaN;
}

// 按成功写出的快照时间计算完整天数。时钟回拨时本次不清理。
export function expiredSnapshots(names: string[], current: string, days: number) {
  const core = getRustCore();
  if (core && typeof core.packageRetentionPlanJson === 'function') {
    if (!Number.isSafeInteger(days) || days < 1) return [];
    const plan = JSON.parse(core.packageRetentionPlanJson(JSON.stringify(names), current, days, 0)) as {
      expired: string[];
    };
    return plan.expired;
  }
  const now = snapshotTime(current);
  if (!Number.isSafeInteger(days) || days < 1 || !Number.isFinite(now)) return [];
  const entries = names.map(name => ({ name, time: snapshotTime(name) }));
  if (entries.some(entry => entry.time > now)) return [];
  return entries.filter(entry => now - entry.time >= days * 86400000).map(entry => entry.name);
}

export function snapshotsToPrune(names: string[], keepLast: number): string[] {
  const keep = Math.floor(Number(keepLast) || 0);
  if (!(keep > 0)) return [];
  const core = getRustCore();
  if (core && typeof core.packageRetentionPlanJson === 'function') {
    const plan = JSON.parse(core.packageRetentionPlanJson(JSON.stringify(names), '', 0, keep)) as {
      excess: string[];
    };
    return plan.excess;
  }
  const snapshots = names
    .flatMap(name => {
      const match = snapshotName.exec(name);
      return match ? [{ name, timestamp: match[1] }] : [];
    })
    .sort((left, right) => left.timestamp.localeCompare(right.timestamp) || left.name.localeCompare(right.name));
  return snapshots.slice(0, Math.max(0, snapshots.length - keep)).map(snapshot => snapshot.name);
}
