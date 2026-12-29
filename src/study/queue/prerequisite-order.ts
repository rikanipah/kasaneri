/** 同日先修子卡补齐与稳定拓扑排序（由共享 Rust 核心 kn-domain 统一实现）。 */
import { callRustDomain } from '../../core/rust-core';
import {
  listRequiredPrerequisitePairs,
  queryReviewCandidatesByIds,
  type QueueCandidateRow,
  type QueueReader,
  type StudyLock,
} from '../store';

/** 同日先修子卡优先于直接先修父卡：在保持原有排序稳定的前提下把 prerequisite 调到 dependent 之前。 */
export function prioritizePrerequisites(repository: QueueReader, ids: string[]): string[] {
  if (ids.length < 2) return ids;
  const edges = listRequiredPrerequisitePairs(repository);
  if (!edges.length) return ids;
  return callRustDomain<string[]>('prioritizePrerequisites', {
    ids,
    edges: edges.map(e => ({ prerequisiteId: e.child, dependentId: e.parent })),
  });
}

/** 补齐已入窗候选卡的同日到期先修子卡（递归涵盖祖先先修链），防止大库流式截断打乱先子后父顺序。 */
export function queryMissingPrerequisiteCandidates(
  repository: QueueReader,
  present: ReadonlySet<string>,
  lock: StudyLock,
  cardScope: { filter: string; args: unknown[] },
  now: number,
): QueueCandidateRow[] {
  if (!present.size) return [];
  const edges = listRequiredPrerequisitePairs(repository);
  if (!edges.length) return [];
  const out = callRustDomain<{ missingPrereqIds: string[] }>('computePrereqGraph', {
    nowMs: Math.trunc(now),
    dayStartHour: 4,
    tz: null,
    edges: edges.map(e => ({ prerequisiteId: e.child, dependentId: e.parent })),
    cards: [],
    presentIds: [...present],
  });
  return out.missingPrereqIds.length
    ? queryReviewCandidatesByIds(repository, lock, cardScope, out.missingPrereqIds, now)
    : [];
}
