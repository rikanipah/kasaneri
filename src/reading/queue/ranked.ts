/** 在完整可出范围逐行比较，常规选卡只保留当前最优项及置尾次序。 */
import { studyDayInterval } from '../../core/study-day';
import type { ReadingQueueCandidateRow } from '../../core/model';
import type { ReadingQueuePort } from './index';

function rank(row: ReadingQueueCandidateRow, port: ReadingQueuePort) {
  const normal = row.action === 'later' || row.action === 'read';
  const days =
    normal || row.pending
      ? Math.max(1, Math.round(Number(row.interval_ms) / 86400000))
      : Math.max(1, Math.round(row.sort_days ?? port.settings.newCardSortBaseDays));
  const late = Math.max(0, studyDayInterval(row.algorithm_due ?? row.due_at, port.now, port.settings.dayStartHour));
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
export function rankedTodo(port: ReadingQueuePort, folderId: string | null, deferred?: ReadonlySet<string>) {
  const all: Rank[] = [];
  let best: Rank | undefined;
  const tail = new Set<string>();
  for (const row of port.repository.reading.iterateQueueByPriority(folderId, port.now)) {
    if (!port.hasDailyQuota(row.folder_id)) continue;
    if (deferred?.has(row.id)) {
      tail.add(row.id);
      continue;
    }
    const item = rank(row, port);
    if (!deferred) all.push(item);
    else if (!best || compare(item, best) < 0) best = item;
  }
  if (!deferred) return all.sort(compare).map(r => r.id);
  if (best) return [best.id];
  for (const id of deferred) if (tail.has(id)) return [id];
  return [];
}
