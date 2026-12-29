/** 在完整可出范围收集配额允许的候选并批量委托共享 Rust 核心执行七级优先度排序。 */
import { callRustDomain } from '../../core/rust-core';
import { hostTimeZone } from '../../core/study-day';
import type { ReadingQueuePort } from './index';

type RankingPort = Pick<ReadingQueuePort, 'now' | 'hasDailyQuota'> & {
  settings: Pick<ReadingQueuePort['settings'], 'dayStartHour' | 'newCardSortBaseDays'>;
  repository: { reading: Pick<ReadingQueuePort['repository']['reading'], 'iterateQueueByPriority'> };
};

export function rankedTodo(
  port: RankingPort,
  folderId: string | null,
  deferred?: ReadonlySet<string>,
  probeOtherThan?: string,
): string[] {
  const candidates: Array<{
    id: string;
    priority: number | null;
    kind: string;
    paused: boolean;
    action: string | null;
    intervalMs: number | null;
    sortDays: number | null;
    dueAt: number;
    algorithmDue: number | null;
    created: string | number | null;
  }> = [];
  let topPriority = -Infinity;
  const quota = new Map<string | null, boolean>();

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
    const prio = row.priority ?? 5;
    // 单张选卡（含 deferred 模式）优先度为第一排序键：非置尾候选已出现更高档时跳过更低档。
    if (deferred && !deferred.has(row.id)) {
      if (prio < topPriority) continue;
      if (prio > topPriority) topPriority = prio;
    }
    candidates.push({
      id: row.id,
      priority: prio,
      kind: row.kind ?? 'topic',
      paused: Boolean(row.paused),
      action: row.action ?? null,
      intervalMs: row.interval_ms !== null && row.interval_ms !== undefined ? Number(row.interval_ms) : null,
      sortDays: row.sort_days !== null && row.sort_days !== undefined ? Number(row.sort_days) : null,
      dueAt: Number(row.due_at),
      algorithmDue: row.algorithm_due !== null && row.algorithm_due !== undefined ? Number(row.algorithm_due) : null,
      created: row.created ?? null,
    });
  }

  if (probeOtherThan !== undefined || candidates.length === 0) return [];
  const res = callRustDomain<{ ids: string[] }>('rankTodoCandidates', {
    nowMs: Math.trunc(port.now),
    dayStartHour: Math.max(0, Math.min(23, Math.trunc(port.settings.dayStartHour))),
    newCardSortBaseDays:
      typeof port.settings.newCardSortBaseDays === 'number' && Number.isFinite(port.settings.newCardSortBaseDays)
        ? port.settings.newCardSortBaseDays
        : 1,
    tz: hostTimeZone(),
    candidates,
    deferredIds: deferred ? [...deferred] : null,
    limit: null,
  });
  return res.ids;
}
