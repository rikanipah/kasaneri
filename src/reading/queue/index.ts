/** 待办区阅读候选收集、优先级继承与原生队列组装子包。 */
import { rankedTodo } from './ranked';
import { t } from '../../core/i18n';
import { assembleReadingPriorityQueue, clampPriority, inheritPriority } from '../../core/priority-queue';
import type { StudySettings } from '../../core/settings';
import type { DomainRepository, ReadingAncestorRow, ReadingQueueCandidateRow } from '../../core/model';

export interface ReadingQueuePort {
  repository: Pick<DomainRepository, 'ascendingTodoPriority'> & {
    readonly reading: Pick<
      DomainRepository['reading'],
      | 'hasAbsolutePriorityNodes'
      | 'iterateQueueWithAbsPriority'
      | 'iterateQueueSimple'
      | 'iterateQueueByPriority'
      | 'queryNodeParentPriorityPositions'
      | 'queryNodeAncestors'
      | 'getNodeParentPriority'
    >;
  };
  settings: StudySettings;
  now: number;
  hasDailyQuota: (folderId: string | null) => boolean;
}

export function buildReadingQueue(
  port: ReadingQueuePort,
  folderId: string | null,
  deferred?: ReadonlySet<string>,
  probeOtherThan?: string,
): string[] {
  if (port.repository.ascendingTodoPriority) return rankedTodo(port, folderId, deferred, probeOtherThan);
  const { repository, settings, now } = port;
  const readingRepo = repository.reading;
  const reads: ReadingQueueCandidateRow[] = [];

  if (readingRepo.hasAbsolutePriorityNodes()) {
    for (const row of readingRepo.iterateQueueWithAbsPriority(folderId, now)) {
      if (!port.hasDailyQuota(row.folder_id)) continue;
      reads.push(row);
      if (reads.length === 500) break;
    }
  } else {
    for (const row of readingRepo.iterateQueueSimple(folderId, now)) {
      if (!port.hasDailyQuota(row.folder_id)) continue;
      reads.push({ ...row });
      if (reads.length === 500) break;
    }
    if (reads.length) {
      const nodeInfo = new Map<string, ReadingAncestorRow>(
        readingRepo.queryNodeParentPriorityPositions(reads.map(r => r.id)).map(r => [r.id, r]),
      );
      for (const row of reads) {
        const info = nodeInfo.get(row.id);
        if (info) {
          row.parent_id = info.parent_id;
          row.priority = info.priority;
          row.position = info.position;
        }
      }
      reads.sort(
        (a, b) => a.due_at - b.due_at || Number(a.position || 0) - Number(b.position || 0) || (a.id < b.id ? -1 : 1),
      );
    }
  }

  const metadata = new Map<string, ReadingAncestorRow>(
    reads.map(row => [row.id, { id: row.id, parent_id: row.parent_id ?? null, priority: row.priority ?? null }]),
  );
  const missingParents = [
    ...new Set(reads.map(row => row.parent_id ?? null).filter((id): id is string => !!id && !metadata.has(id))),
  ];
  if (missingParents.length) {
    for (const row of readingRepo.queryNodeAncestors(missingParents)) {
      if (!metadata.has(row.id)) metadata.set(row.id, row);
    }
  }

  const pathFrom = (id: string) => {
    const chain: ReadingAncestorRow[] = [];
    const seen = new Set<string>();
    let current: string | null = id;
    while (current) {
      if (seen.has(current)) throw Error(t('目录包含循环关系。'));
      seen.add(current);
      let node = metadata.get(current);
      if (!node) {
        node = readingRepo.getNodeParentPriority(current);
        if (node) metadata.set(current, node);
      }
      if (!node) break;
      chain.push(node);
      current = node.parent_id;
    }
    return chain;
  };

  const fallbackPriority = clampPriority(settings.defaultPriority);
  const entries = reads.map(row => {
    const path = pathFrom(row.id);
    const priority = inheritPriority(
      path.map(node => node.priority),
      fallbackPriority,
    );
    return {
      id: row.id,
      priority,
      pathIds: path.reverse().map(node => node.id),
      nextAtMs: row.due_at,
      dueAtMs: row.due_at,
      intervalMs: row.interval_ms,
    };
  });

  return assembleReadingPriorityQueue(entries, {
    nowMs: now,
    initialIntervalMs: settings.newCardSortBaseDays * 86400000,
    priorityRatio: 5,
    disperse: settings.directoryDispersion !== false,
  }).map(row => row.id);
}

export { rankedTodo };
