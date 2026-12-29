/** Worker 同步事件流、内容版本、附件分块与冲突裁决动作处理器。 */
import { t } from '../../core/i18n';
import { LEGACY_TODO_PRIORITY_SCALE, ASCENDING_TODO_PRIORITY_SCALE } from '../../core/priority-queue';
import { callRustDomain } from '../../core/rust-core';
import type { SyncRepository } from '../../data/repositories';
import {
  readClearRatingChoice,
  readSyncArchiveConflict,
  readSyncChooseContent,
  readSyncContentCursor,
  readSyncDiscardContent,
  readSyncRememberConflict,
  readSyncResolveConflict,
  readSyncResolveStructure,
  readSyncSettingsSave,
} from '../../data/contracts';
import { hasLegacyPriorityLayout, hasAscendingPriorityLayout } from '../../data/migrations';
import type { ContentAssets } from '../../sync/content-sync';
import type { ContentJournal } from '../../sync/content-sync';
import {
  archiveScheduleConflict,
  collectSyncDecisions,
  conflictResolutionKey,
  isConflictFile,
  isObsoleteConflict,
  supersededPause,
  rememberScheduleConflict,
  storedScheduleConflicts,
  syncDecisionDispute,
  syncDecisionFor,
} from '../../sync/conflicts';
import { listClearRatings, collectMemoryGarbage, collectSyncOps } from '../../sync/op-reducers';
import { BRANCH_HANDLERS } from './sync-branch';
import { READING_POINT_HANDLERS } from './reading-points';
import { STRUCTURE_HANDLERS } from './sync-structure';
import { SETTINGS_HANDLERS } from './sync-settings-actions';
import type { WorkerActionHandler, WorkerHandlers, WorkerAccess } from '../context';

// 版本读取、裁决和附件分块不共用整份日志服务。
type JournalAction<K extends keyof ContentJournal, Extra = unknown> = WorkerActionHandler<
  Extra & { readonly ops: { contentJournal(): Pick<ContentJournal, K> } }
>;
type AssetAction<K extends keyof ContentAssets> = WorkerActionHandler<{
  readonly ops: { contentAssets(): Pick<ContentAssets, K> };
}>;
type UpdateTree = WorkerAccess<{ directory: 'invalidate'; study: 'hierarchyChanged' | 'register' }>;
type Invalidate = WorkerAccess<{ study: 'invalidate' }>;
type Replay = WorkerAccess<{ study: 'invalidate' | 'hierarchyChanged'; directory: 'invalidate' }>;
// 同步存储函数要求的仓储参数保留在各自入口，避免给其他动作附带授权。
type StoredAction<R, Extra = unknown> = WorkerActionHandler<Extra & { readonly repository: R }>;
type SyncConfiguration = ReturnType<typeof readSyncSettingsSave>;
type SyncOpIndexPlan = { indexId: string | null; persist: boolean };
type SyncOpStreamPlan = {
  indexId: string;
  persistIndex: boolean;
  ops: unknown[];
  nextSeq: number;
  more: boolean;
  reset?: boolean;
};
type SyncOpCursorPlan = { seq: number | null; write: boolean; storedSeq: number; now: number };
type IndexSettings = {
  getSetting(key: 'syncOpIndexId'): unknown;
  setSetting(key: 'syncOpIndexId', value: string): void;
};
const readOpIndex = (raw: unknown): string | null => (typeof raw === 'string' && raw ? raw : null);
type SyncHandlers = typeof READING_POINT_HANDLERS &
  typeof STRUCTURE_HANDLERS &
  typeof SETTINGS_HANDLERS &
  typeof BRANCH_HANDLERS &
  WorkerHandlers<{
    syncCacheCandidates: { repository: 'cacheCandidates' };
    syncIdsAll: { ops: 'getEventIndex' };
    syncPendingCounts: { syncData: 'pendingSyncCounts' };
    syncLegacyDecisions: { syncData: 'listLegacyDecisions' };
  }> & {
    syncSaveSettings: StoredAction<{
      transaction<T>(callback: () => T): T;
      setSetting(key: 'syncSettings', value: SyncConfiguration['config']): void;
      setSetting(key: 'syncSecret', value: SyncConfiguration['secret']): void;
      setSetting(key: 'syncDeviceName', value: SyncConfiguration['name']): void;
    }>;
    syncOps: StoredAction<Parameters<typeof collectSyncOps>[0]>;
    syncPriorityScale: StoredAction<{
      getSetting(key: 'localRestoreGeneration'): unknown;
      readonly db: Parameters<typeof hasAscendingPriorityLayout>[0] & Parameters<typeof hasLegacyPriorityLayout>[0];
    }>;
    syncOpIndex: StoredAction<IndexSettings>;
    syncOpsStreamMax: StoredAction<{ readonly sync: Pick<SyncRepository, 'readSyncOpMaxSeq'> }>;
    syncOpsStream: StoredAction<IndexSettings & { readonly sync: Pick<SyncRepository, 'planSyncOpsStreamInput'> }>;
    syncOpCursor: StoredAction<{ readonly sync: Pick<SyncRepository, 'readSyncOpCursor' | 'writeSyncOpCursor'> }>;
    syncApplyOps: WorkerActionHandler<Replay & WorkerAccess<{ ops: 'applyIncomingOps' }>>;
    syncReplayPending: WorkerActionHandler<Replay & WorkerAccess<{ ops: 'replayPending' }>>;
    syncContentList: JournalAction<
      'enqueueUntracked' | 'captureDirty' | 'listSince' | 'indexId' | 'listVersionIds',
      WorkerAccess<{ syncData: 'hasDirtyContent' }>
    >;
    syncContentPeerSeq: JournalAction<'peerSeq'>;
    syncContentPeerSeqSave: JournalAction<'savePeerSeq'>;
    syncContentPrepareFull: JournalAction<'prepareFullSync'>;
    syncContentAcknowledge: JournalAction<'acknowledge'>;
    syncContentGc: JournalAction<'collectGarbage', { readonly repository: Parameters<typeof collectMemoryGarbage>[0] }>;
    syncContentRead: JournalAction<'readVersions'>;
    syncContentMissing: JournalAction<'missingVersionIds'>;
    syncContentReceive: JournalAction<'receive'>;
    syncContentDelete: JournalAction<'receiveDeletion', UpdateTree>;
    syncContentConflicts: JournalAction<'listConflicts'>;
    syncResolveStructure: JournalAction<'resolveStructure', UpdateTree>;
    syncChooseContent: JournalAction<'choose' | 'apply', UpdateTree>;
    syncDiscardContent: JournalAction<'discard', WorkerAccess<{ study: 'hierarchyChanged'; directory: 'invalidate' }>>;
    syncContentAssetRead: AssetAction<'read'>;
    syncContentAssetReceive: AssetAction<'receive'>;
    syncContentAssetAbort: AssetAction<'abort'>;
    syncContentAssetResume: AssetAction<'resume'>;
    syncContentApply: JournalAction<'applyPending', UpdateTree & WorkerAccess<{ repository: 'getNode' }>>;
    syncConflictRecords: StoredAction<
      Parameters<typeof storedScheduleConflicts>[0] & Parameters<typeof syncDecisionDispute>[0]
    >;
    syncRememberConflict: StoredAction<Parameters<typeof rememberScheduleConflict>[0]>;
    syncArchiveConflict: StoredAction<Parameters<typeof archiveScheduleConflict>[0]>;
    syncConflictObsolete: StoredAction<Parameters<typeof isObsoleteConflict>[0]>;
    syncConflictResolutions: StoredAction<
      Parameters<typeof syncDecisionFor>[0] &
        Parameters<typeof supersededPause>[0] &
        Parameters<typeof isObsoleteConflict>[0]
    >;
    syncHistoryExchange: WorkerActionHandler<Invalidate & WorkerAccess<{ ops: 'exchangeHistory' }>>;
    syncClearRatings: StoredAction<Parameters<typeof listClearRatings>[0], WorkerAccess<{ repository: 'getNode' }>>;
    syncChooseRatings: WorkerActionHandler<Invalidate & WorkerAccess<{ ops: 'chooseRatings' }>>;
    syncResolveConflict: WorkerActionHandler<Invalidate & WorkerAccess<{ ops: 'resolveConflict' }>>;
    syncDecisions: StoredAction<Parameters<typeof collectSyncDecisions>[0]>;
    syncApplyDecisions: WorkerActionHandler<Invalidate & WorkerAccess<{ ops: 'applyDecisions' }>>;
  };

export const SYNC_HANDLERS: SyncHandlers = {
  ...READING_POINT_HANDLERS,
  ...STRUCTURE_HANDLERS,
  ...SETTINGS_HANDLERS,
  syncSaveSettings: (ctx, payload) => {
    const input = readSyncSettingsSave(payload);
    ctx.repository.transaction(() => {
      ctx.repository.setSetting('syncSettings', input.config);
      ctx.repository.setSetting('syncSecret', input.secret);
      ctx.repository.setSetting('syncDeviceName', input.name);
    });
    return undefined;
  },
  syncIdsAll: (ctx, _payload, body) => {
    const index = ctx.ops.getEventIndex();
    const studyChanges = body.studyChanges === 1;
    const eventReceipts = body.eventReceipts === 1;
    const discardReceipts = eventReceipts && body.discardReceipts === 1;
    if (body.digestOnly === true) return index.digest(studyChanges, eventReceipts, discardReceipts);
    return eventReceipts ? index.listing(studyChanges, discardReceipts) : index.ids(studyChanges);
  },
  syncOps: (ctx, _payload, body) =>
    collectSyncOps(ctx.repository, Array.isArray(body.ids) ? (body.ids as string[]) : []),
  syncPriorityScale: (ctx, _payload, body) => {
    const db = ctx.repository.db;
    const scale = hasAscendingPriorityLayout(db)
      ? ASCENDING_TODO_PRIORITY_SCALE
      : hasLegacyPriorityLayout(db)
        ? LEGACY_TODO_PRIORITY_SCALE
        : null;
    if (!body.includeRestore) return scale;
    const generation = ctx.repository.getSetting('localRestoreGeneration');
    if (generation === null) return scale;
    if (typeof generation !== 'string' || !/^[a-f0-9]{64}$/.test(generation)) throw Error(t('资料库完整性校验失败。'));
    return { scale, generation };
  },
  syncOpIndex: (ctx, _payload, body) => {
    const plan = callRustDomain<SyncOpIndexPlan>('planSyncIndex', {
      existingIndexId: readOpIndex(ctx.repository.getSetting('syncOpIndexId')),
      readOnly: body.readOnly === true,
    });
    if (plan.persist && plan.indexId !== null) ctx.repository.setSetting('syncOpIndexId', plan.indexId);
    return plan.indexId;
  },
  syncOpsStreamMax: ctx =>
    callRustDomain<number>('planSyncOpsStreamMax', { maxSeq: ctx.repository.sync.readSyncOpMaxSeq() }),
  syncOpsStream: (ctx, _payload, body) => {
    const input = ctx.repository.sync.planSyncOpsStreamInput({
      existingIndexId: readOpIndex(ctx.repository.getSetting('syncOpIndexId')),
      sinceSeq: Number(body.sinceSeq),
      limit: Number(body.limit),
      indexId: String(body.indexId ?? ''),
      studyChanges: body.studyChanges === 1,
    });
    const plan = callRustDomain<SyncOpStreamPlan>('planSyncOpsStream', input);
    if (plan.persistIndex) ctx.repository.setSetting('syncOpIndexId', plan.indexId);
    return plan.reset === true
      ? { indexId: plan.indexId, ops: [], nextSeq: 0, reset: true, more: false }
      : { indexId: plan.indexId, ops: plan.ops, nextSeq: plan.nextSeq, more: plan.more };
  },
  syncOpCursor: (ctx, _payload, body) => {
    const deviceId = String(body.deviceId ?? '');
    const indexId = String(body.indexId ?? '');
    const plan = callRustDomain<SyncOpCursorPlan>('planSyncCursor', {
      deviceId,
      indexId,
      hasSeq: body.seq !== undefined,
      seq: body.seq === undefined ? null : Number(body.seq),
      currentSeq: deviceId && indexId ? ctx.repository.sync.readSyncOpCursor(deviceId, indexId) : 0,
      now: Date.now(),
    });
    if (plan.write) ctx.repository.sync.writeSyncOpCursor(deviceId, indexId, plan.storedSeq, plan.now);
    return plan.seq;
  },
  syncApplyOps: async (ctx, _payload, body) => {
    const incoming = Array.isArray(body.ops) ? (body.ops as Parameters<typeof ctx.ops.applyIncomingOps>[0]) : [];
    if (body.cursor !== undefined && !Array.isArray(body.ops)) throw Error(t('同步数据无效。'));
    const applied = ctx.ops.applyIncomingOps(incoming, body.cursor, typeof body.peer === 'string' ? body.peer : '');
    if (applied.zonesChanged) {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    } else ctx.study.invalidate();
    return applied;
  },
  syncReplayPending: async ctx => {
    const replayed = ctx.ops.replayPending();
    if (replayed.zonesChanged) {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    } else ctx.study.invalidate();
    return replayed;
  },
  syncContentList: (ctx, _payload, body) => {
    const content = ctx.ops.contentJournal();
    const since = body.since;
    if (since !== undefined) {
      if (!Number.isSafeInteger(since) || (since as number) < 0) throw Error(t('卡片版本分页参数无效。'));
      if (since === 0) content.enqueueUntracked();
      while (ctx.repository.sync.hasDirtyContent()) content.captureDirty();
      return { ...content.listSince(since as number), indexId: content.indexId() };
    }
    const after = (body.after ?? null) as string | null;
    if (after === null) {
      content.enqueueUntracked();
      while (ctx.repository.sync.hasDirtyContent()) content.captureDirty();
    }
    return content.listVersionIds(after);
  },
  syncContentPeerSeq: (ctx, _payload, body) =>
    ctx.ops.contentJournal().peerSeq(String(body.deviceId || ''), String(body.indexId || '')),
  syncContentPeerSeqSave: (ctx, payload) => {
    const input = readSyncContentCursor(payload);
    ctx.ops.contentJournal().savePeerSeq(input.deviceId, input.indexId, input.seq);
    return true;
  },
  syncContentPrepareFull: ctx => ctx.ops.contentJournal().prepareFullSync(),
  syncContentAcknowledge: (ctx, payload) => {
    const input = readSyncContentCursor(payload);
    return ctx.ops.contentJournal().acknowledge(input.deviceId, input.indexId, input.seq);
  },
  syncPendingCounts: ctx => ctx.repository.sync.pendingSyncCounts(),
  syncContentGc: (ctx, _payload, body) => {
    const garbage = ctx.ops.contentJournal().collectGarbage(body as Parameters<ContentJournal['collectGarbage']>[0]);
    return {
      ...garbage,
      memory: collectMemoryGarbage(
        ctx.repository,
        Date.now(),
        Number(body.olderThanMs) > 0 ? Number(body.olderThanMs) : undefined,
      ),
    };
  },
  syncContentRead: (ctx, _payload, body) =>
    ctx.ops.contentJournal().readVersions(body.ids as Parameters<ContentJournal['readVersions']>[0]),
  syncContentMissing: (ctx, _payload, body) =>
    ctx.ops.contentJournal().missingVersionIds(body.ids as Parameters<ContentJournal['missingVersionIds']>[0]),
  syncContentReceive: (ctx, _payload, body) => {
    ctx.ops.contentJournal().receive(body.versions as Parameters<ContentJournal['receive']>[0]);
    return true;
  },
  ...BRANCH_HANDLERS,
  syncContentDelete: async (ctx, _payload, body) => {
    const report = ctx.ops
      .contentJournal()
      .receiveDeletion(body.deletion, body.restore, body.protectedIds, body.historyDigest);
    if (report.changed) {
      ctx.directory.invalidate();
      ctx.study.register(report.receipt.nodeId);
      await ctx.study.hierarchyChanged();
    }
    return report;
  },
  syncContentConflicts: ctx => ctx.ops.contentJournal().listConflicts(true),
  syncResolveStructure: async (ctx, payload) => {
    const input = readSyncResolveStructure(payload);
    const outcome = ctx.ops.contentJournal().resolveStructure(input);
    if (outcome.status === 'applied') {
      ctx.directory.invalidate();
      if (input.choice === 'recreate') ctx.study.register(input.nodeId);
      await ctx.study.hierarchyChanged();
    }
    return outcome;
  },
  syncChooseContent: async (ctx, payload) => {
    const { nodeId, heads, selected } = readSyncChooseContent(payload);
    const journal = ctx.ops.contentJournal();
    const decision = journal.choose(nodeId, heads, selected);
    const outcome = journal.apply(nodeId, false, decision.value === null ? decision.id : undefined);
    if (outcome.status === 'applied') {
      ctx.directory.invalidate();
      ctx.study.register(nodeId);
      await ctx.study.hierarchyChanged();
    }
    return outcome;
  },
  syncDiscardContent: async (ctx, payload) => {
    const { nodeId, heads } = readSyncDiscardContent(payload);
    const outcome = ctx.ops.contentJournal().discard(nodeId, heads);
    if (outcome.status === 'applied') {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    }
    return outcome;
  },
  syncCacheCandidates: (ctx, _payload, body) => ctx.repository.cacheCandidates(body.ids),
  syncContentAssetRead: (ctx, _payload, body) =>
    ctx.ops
      .contentAssets()
      .read(body.id as Parameters<ContentAssets['read']>[0], body.offset as Parameters<ContentAssets['read']>[1]),
  syncContentAssetReceive: (ctx, _payload, body) =>
    ctx.ops
      .contentAssets()
      .receive(
        body.id as Parameters<ContentAssets['receive']>[0],
        body.chunk as Parameters<ContentAssets['receive']>[1],
      ),
  syncContentAssetAbort: (ctx, _payload, body) => {
    ctx.ops.contentAssets().abort(body.id as Parameters<ContentAssets['abort']>[0]);
    return true;
  },
  syncContentAssetResume: (ctx, _payload, body) =>
    ctx.ops.contentAssets().resume(body.id as Parameters<ContentAssets['resume']>[0]),
  syncContentApply: async (ctx, _payload, body) => {
    const outcomes = ctx.ops
      .contentJournal()
      .applyPending(new Set<string>((body.protectedIds as string[] | undefined) ?? []));
    const applied = outcomes.filter(item => item.result.status === 'applied');
    if (applied.length) {
      ctx.directory.invalidate();
      for (const item of applied) ctx.study.register(item.nodeId);
      await ctx.study.hierarchyChanged();
    }
    const missingAssets = new Set<string>();
    const editingIds: string[] = [];
    // 等待详情只列前 200 条，结构冲突总数必须在截断前计算。
    let structureConflicts = 0;
    for (const { nodeId, result: outcome } of outcomes) {
      if (outcome.status === 'pending' && ['children', 'structure', 'cycle', 'restore'].includes(outcome.reason))
        structureConflicts++;
      if (outcome.status === 'pending' && outcome.reason === 'attachment')
        for (const id of outcome.ids) missingAssets.add(id);
      if (outcome.status === 'pending' && outcome.reason === 'editing') editingIds.push(nodeId);
    }
    const waiting = outcomes
      .filter(item => item.result.status === 'pending')
      .slice(0, 200)
      .map(item => {
        const outcome = item.result as { reason?: string; ids?: string[] };
        const node = ctx.repository.getNode(item.nodeId, true) as { title?: string } | null;
        const ids = outcome.ids ?? [];
        const blockingCards =
          outcome.reason === 'children'
            ? ids.slice(0, 5).map(id => ({ id, title: ctx.repository.getNode(id)?.title ?? '' }))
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
      structureConflicts,
      waiting,
    };
  },
  syncConflictRecords: (ctx, _payload, body) => {
    const diskFiles = new Set(Array.isArray(body.diskFiles) ? body.diskFiles : []);
    return storedScheduleConflicts(ctx.repository).flatMap(record => {
      if (
        body.includeArchived ||
        !record.archived ||
        (record.reason !== 'content-deletion' && syncDecisionDispute(ctx.repository, record.detail))
      )
        return [record];
      // 仅带回磁盘上仍有同名文件的历史，供列表核对身份，不重新打开已归档项。
      return diskFiles.has(record.file) ? [{ ...record, referenceOnly: true }] : [];
    });
  },
  syncRememberConflict: (ctx, payload) => {
    const input = readSyncRememberConflict(payload);
    rememberScheduleConflict(ctx.repository, input.detail, input.peer, input.file, input.peerDeviceId);
    return true;
  },
  syncArchiveConflict: (ctx, payload) => {
    const input = readSyncArchiveConflict(payload);
    archiveScheduleConflict(ctx.repository, input.file, input.reason);
    return true;
  },
  syncConflictObsolete: (ctx, _payload, body) =>
    isObsoleteConflict(ctx.repository, body.conflict as Parameters<typeof isObsoleteConflict>[1]),
  syncConflictResolutions: (ctx, _payload, body) => {
    const items = Array.isArray(body.items)
      ? (body.items as Array<{ file: string; detail: Parameters<typeof syncDecisionFor>[1] }>)
      : [];
    const rows = items
      .filter(item => isConflictFile(item.file))
      .map(({ file, detail }) => ({
        file,
        detail,
        resolution: syncDecisionFor(ctx.repository, detail) ?? ctx.repository.getSetting(conflictResolutionKey(file)),
        dispute: syncDecisionDispute(ctx.repository, detail),
      }));
    // 一次请求核对多项过期状态。单项查询异常时保留原有的逐条补查路径。
    const batch = body.checkObsolete === true && rows.filter(row => !row.resolution && !row.dispute).length > 1;
    return Object.fromEntries(
      rows.map(({ file, detail, resolution, dispute }) => {
        if (!resolution && !dispute && supersededPause(ctx.repository, detail))
          return [file, { resolution, dispute, obsolete: true, superseded: true }];
        if (batch && !resolution && !dispute) {
          try {
            return [file, { resolution, dispute, obsolete: isObsoleteConflict(ctx.repository, detail) }];
          } catch {
            // 不把未能核实的记录标成已过期。
          }
        }
        return [file, { resolution, dispute }];
      }),
    );
  },
  syncHistoryExchange: (ctx, payload) => {
    const result = ctx.ops.exchangeHistory(payload);
    if (result.applied) ctx.study.invalidate();
    return result;
  },
  syncClearRatings: ctx =>
    listClearRatings(ctx.repository).map(group => ({
      ...group,
      title: ctx.repository.getNode(group.cardId)?.title ?? '',
    })),
  syncChooseRatings: (ctx, payload) => {
    ctx.ops.chooseRatings(readClearRatingChoice(payload));
    ctx.study.invalidate();
    return true;
  },
  syncResolveConflict: (ctx, payload) => {
    const input = readSyncResolveConflict(payload);
    const result = ctx.ops.resolveConflict(input.file, input.conflict, input.choice);
    ctx.study.invalidate();
    return result;
  },
  syncDecisions: ctx => collectSyncDecisions(ctx.repository),
  syncApplyDecisions: (ctx, _payload, body) => {
    const result = ctx.ops.applyDecisions(body.decisions);
    ctx.study.invalidate();
    return result;
  },
  syncLegacyDecisions: ctx => ctx.repository.sync.listLegacyDecisions(),
};
