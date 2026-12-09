/** Worker 同步内容与冲突处理器：版本分页、写回、结构裁决与待处理统计。 */
import { t } from '../core/i18n';
import type { Repository } from '../data/database';
import type { DirectoryProjection } from '../folders/directory';
import type { StudyService } from '../study/study';
import type { ContentJournal } from '../sync/content-journal';
import { readSyncChooseContent, readSyncDiscardContent, readSyncResolveStructure } from '../data/contracts';

export interface SyncWorkerDeps {
  repository: Repository;
  directory: DirectoryProjection;
  study: StudyService;
  contentJournal(): ContentJournal;
}

export function handleSyncContentList(deps: SyncWorkerDeps, payload: any) {
  const content = deps.contentJournal();
  const since = payload?.since;
  if (since !== undefined) {
    if (!Number.isSafeInteger(since) || since < 0) throw Error(t('卡片版本分页参数无效。'));
    if (since === 0) content.enqueueUntracked();
    while (deps.repository.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get()) content.captureDirty();
    return { ...content.listSince(since), indexId: content.indexId() };
  }
  const after = payload?.after ?? null;
  if (after === null) {
    content.enqueueUntracked();
    while (deps.repository.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get()) content.captureDirty();
  }
  return content.listVersionIds(after);
}

export function handleSyncPendingCounts(deps: SyncWorkerDeps) {
  const count = (sql: string) => Number(deps.repository.query(sql).get()?.n) || 0;
  return {
    dirty: count('SELECT count(*) AS n FROM sync_content_dirty'),
    staged: count("SELECT count(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'"),
    pending: count('SELECT count(*) AS n FROM sync_content_pending'),
  };
}

export async function handleSyncResolveStructure(deps: SyncWorkerDeps, payload: any) {
  const input = readSyncResolveStructure(payload);
  const outcome = deps.contentJournal().resolveStructure(input);
  if (outcome.status === 'applied') {
    deps.directory.invalidate();
    if (input.choice === 'recreate') deps.study.register(input.nodeId);
    await deps.study.hierarchyChanged();
  }
  return outcome;
}

export async function handleSyncChooseContent(deps: SyncWorkerDeps, payload: any) {
  const { nodeId, heads, selected } = readSyncChooseContent(payload);
  const journal = deps.contentJournal();
  journal.choose(nodeId, heads, selected);
  const outcome = journal.apply(nodeId);
  if (outcome.status === 'applied') {
    deps.directory.invalidate();
    deps.study.register(nodeId);
    await deps.study.hierarchyChanged();
  }
  return outcome;
}

export async function handleSyncDiscardContent(deps: SyncWorkerDeps, payload: any) {
  const { nodeId } = readSyncDiscardContent(payload);
  const outcome = deps.contentJournal().discard(nodeId);
  if (outcome.status === 'applied') {
    deps.directory.invalidate();
    await deps.study.hierarchyChanged();
  }
  return outcome;
}

export async function handleSyncContentApply(deps: SyncWorkerDeps, payload: any) {
  const outcomes = deps.contentJournal().applyPending(new Set<string>(payload?.protectedIds ?? []));
  const applied = outcomes.filter(item => item.result.status === 'applied');
  if (applied.length) {
    deps.directory.invalidate();
    for (const item of applied) deps.study.register(item.nodeId);
    await deps.study.hierarchyChanged();
  }
  const missingAssets = new Set<string>();
  const editingIds: string[] = [];
  for (const { nodeId, result: outcome } of outcomes) {
    if (outcome.status === 'pending' && outcome.reason === 'attachment')
      for (const id of outcome.ids) missingAssets.add(id);
    if (outcome.status === 'pending' && outcome.reason === 'editing') editingIds.push(nodeId);
  }
  const waiting = outcomes
    .filter(item => item.result.status === 'pending')
    .slice(0, 200)
    .map(item => {
      const outcome = item.result as { reason?: string; ids?: string[] };
      const node = deps.repository.getNode(item.nodeId, true) as { title?: string } | null;
      const ids = outcome.ids ?? [];
      const blockingCards =
        outcome.reason === 'children'
          ? ids.slice(0, 5).map(id => ({ id, title: deps.repository.getNode(id)?.title ?? '' }))
          : undefined;
      return {
        nodeId: item.nodeId,
        reason: String(outcome.reason || ''),
        ids,
        title: String(node?.title || ''),
        blockingCards,
      };
    });
  return {
    applied: applied.length,
    merged: applied.filter(item => item.result.status === 'applied' && item.result.merged).length,
    conflicts: outcomes.filter(item => item.result.status === 'conflict').length,
    pending: outcomes.filter(item => item.result.status === 'pending').length,
    missingAssets: [...missingAssets],
    editingIds,
    waiting,
  };
}
