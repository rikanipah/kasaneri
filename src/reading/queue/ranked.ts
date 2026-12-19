/** 在完整可出范围逐行比较，常规选卡只保留当前最优项及置尾次序。 */
import { dayStartMs, studyDayInterval } from '../../core/study-day';
import type { ReadingQueueCandidateRow } from '../../core/model';
import type { ReadingQueuePort } from './index';

type RankingPort = Pick<ReadingQueuePort, 'now' | 'hasDailyQuota'> & {
  settings: Pick<ReadingQueuePort['settings'], 'dayStartHour' | 'newCardSortBaseDays'>;
  repository: { reading: Pick<ReadingQueuePort['repository']['reading'], 'iterateQueueByPriority'> };
};

function rank(row: ReadingQueueCandidateRow, port: RankingPort, late: number) {
  const normal = row.action === 'later' || row.action === 'read';
  const days =
    normal || row.pending
      ? Math.max(1, Math.round(Number(row.interval_ms) / 86400000))
      : Math.max(1, Math.round(row.sort_days ?? port.settings.newCardSortBaseDays));
  return {
    id: row.id,
    priority: row.priority ?? 5,
    kind: row.kind === 'cloze' ? (row.paused ? 0 : 1) : row.kind === 'material' ? 2 : 3,
    late,
    days,
    state: row.pending ? 0 : normal ? 2 : 1,
    read: Number(row.action === 'read'),
    created: Date.parse(row.created ?? '') || 0,
  };
}
type Rank = ReturnType<typeof rank>;
function compare(a: Rank, b: Rank) {
  return (
    b.priority - a.priority ||
    a.kind - b.kind ||
    b.late * a.days - a.late * b.days ||
    a.state - b.state ||
    a.days - b.days ||
    a.read - b.read ||
    a.created - b.created ||
    (a.id < b.id ? -1 : a.id === b.id ? 0 : 1)
  );
}
export function rankedTodo(
  port: RankingPort,
  folderId: string | null,
  deferred?: ReadonlySet<string>,
  probeOtherThan?: string,
) {
  const all: Rank[] = [];
  let best: Rank | undefined;
  const tail = new Set<string>();
  // 配额在本次只读选卡期间不变。局部缓存只活到本次扫描结束，不跨评价、撤销或日界线。
  const quota = new Map<string | null, boolean>();
  const hour = port.settings.dayStartHour;
  const today = dayStartMs(port.now, hour);
  for (const row of port.repository.reading.iterateQueueByPriority(folderId, port.now)) {
    let available = quota.get(row.folder_id);
    if (available === undefined) {
      available = port.hasDailyQuota(row.folder_id);
      quota.set(row.folder_id, available);
    }
    if (!available) continue;
    // 置尾前只探测是否有其他可推项。事务后重新排名，纳入刚到期或被其他连接修改的卡片。
    if (probeOtherThan !== undefined) {
      if (row.id !== probeOtherThan) return [row.id];
      continue;
    }
    if (deferred?.has(row.id)) {
      tail.add(row.id);
      continue;
    }
    // 优先度是第一排序键。单张选卡已有更优项时，无需换算低档的学习日和创建时间。
    if (best && (row.priority ?? 5) < best.priority) continue;
    const due = row.algorithm_due ?? row.due_at;
    const late = due >= today ? 0 : Math.max(0, studyDayInterval(due, port.now, hour));
    const item = rank(row, port, late);
    if (!deferred) all.push(item);
    else if (!best || compare(item, best) < 0) best = item;
  }
  if (!deferred) return all.sort(compare).map(r => r.id);
  if (best) return [best.id];
  for (const id of deferred) if (tail.has(id)) return [id];
  return [];
}
