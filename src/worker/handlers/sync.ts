/** Worker 同步事件流、内容版本、附件分块与冲突裁决动作处理器。 */
import { t } from '../../core/i18n';
import {
  readSyncArchiveConflict,
  readSyncChooseContent,
  readSyncContentCursor,
  readSyncDiscardContent,
  readSyncRememberConflict,
  readSyncResolveConflict,
  readSyncResolveStructure,
  readSyncSettingsResolve,
  readSyncSettingsSave,
} from '../../data/contracts';
import type { ContentAssets } from '../../sync/content-sync';
import type { ContentJournal } from '../../sync/content-sync';
import { conflictResolutionKey, isConflictFile } from '../../sync/conflicts';
import type { WorkerActionHandler } from '../context';

export const SYNC_HANDLERS: { [key: string]: WorkerActionHandler } = {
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
  syncOps: (ctx, _payload, body) => ctx.ops.sync.collectSyncOps(Array.isArray(body.ids) ? (body.ids as string[]) : []),
  syncOpIndex: ctx => ctx.ops.sync.syncOpIndexId(),
  syncOpsStreamMax: ctx => ctx.ops.sync.maxSyncOpSeq(),
  syncOpsStream: (ctx, _payload, body) => {
    const sinceSeq = Number(body.sinceSeq);
    const limit = Number(body.limit);
    const indexId = String(body.indexId ?? '');
    if (!Number.isSafeInteger(sinceSeq) || sinceSeq < 0 || !Number.isSafeInteger(limit) || limit < 1)
      throw Error(t('同步游标无效。'));
    const streamIndex = ctx.ops.sync.syncOpIndexId();
    if (indexId && indexId !== streamIndex)
      return { indexId: streamIndex, ops: [], nextSeq: 0, reset: true, more: false };
    const window = ctx.ops.sync.syncOpWindow(sinceSeq, Math.min(limit, 5000), body.studyChanges === 1);
    return {
      indexId: streamIndex,
      ops: ctx.ops.sync.collectSyncOps(window.ids),
      nextSeq: window.nextSeq,
      more: window.more,
    };
  },
  syncOpCursor: (ctx, _payload, body) => {
    const deviceId = String(body.deviceId ?? '');
    const indexId = String(body.indexId ?? '');
    if (!deviceId || !indexId) throw Error(t('同步游标无效。'));
    if (body.seq === undefined) return ctx.ops.sync.readSyncOpCursor(deviceId, indexId);
    ctx.ops.sync.writeSyncOpCursor(deviceId, indexId, Number(body.seq));
    return Number(body.seq);
  },
  syncApplyOps: async (ctx, _payload, body) => {
    const applied = ctx.ops.sync.applySyncOps(
      Array.isArray(body.ops) ? (body.ops as Parameters<typeof ctx.ops.sync.applySyncOps>[0]) : [],
    );
    if (applied.zonesChanged) {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    } else ctx.study.invalidate();
    return applied;
  },
  syncReplayPending: async ctx => {
    const replayed = ctx.ops.sync.replayPendingSyncOps();
    if (replayed.zonesChanged) {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    } else ctx.study.invalidate();
    return replayed;
  },
  syncSettingsExport: (ctx, _payload, body) =>
    ctx.repository.exportSyncedSettings(body.deviceId ? String(body.deviceId) : undefined),
  syncSettingsReceive: async (ctx, _payload, body) =>
    ctx.study.applySyncedSettings(
      () =>
        ctx.repository.receiveSyncedSettings(
          Array.isArray(body.snapshots) ? body.snapshots : [],
          String(body.peer || ''),
          body.deviceId ? String(body.deviceId) : undefined,
        ),
      received => received.applied.length > 0,
    ),
  syncSettingsConflicts: ctx => ctx.repository.listSettingsConflicts(),
  syncSettingsResolve: async (ctx, payload) => {
    const input = readSyncSettingsResolve(payload);
    return ctx.study.applySyncedSettings(
      () => ctx.repository.resolveSettingsConflict(input.key, input.choice, Date.now(), input.deviceId),
      () => true,
    );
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
      memory: ctx.ops.sync.collectMemoryGarbage(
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
    journal.choose(nodeId, heads, selected);
    const outcome = journal.apply(nodeId);
    if (outcome.status === 'applied') {
      ctx.directory.invalidate();
      ctx.study.register(nodeId);
      await ctx.study.hierarchyChanged();
    }
    return outcome;
  },
  syncDiscardContent: async (ctx, payload) => {
    const { nodeId } = readSyncDiscardContent(payload);
    const outcome = ctx.ops.contentJournal().discard(nodeId);
    if (outcome.status === 'applied') {
      ctx.directory.invalidate();
      await ctx.study.hierarchyChanged();
    }
    return outcome;
  },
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
      waiting,
    };
  },
  syncConflictRecords: (ctx, _payload, body) =>
    ctx.ops.sync
      .storedScheduleConflicts()
      .filter(
        record => Boolean(body.includeArchived) || !record.archived || ctx.ops.sync.syncDecisionDispute(record.detail),
      ),
  syncRememberConflict: (ctx, payload) => {
    const input = readSyncRememberConflict(payload);
    ctx.ops.sync.rememberScheduleConflict(input.detail, input.peer, input.file);
    return true;
  },
  syncArchiveConflict: (ctx, payload) => {
    const input = readSyncArchiveConflict(payload);
    ctx.ops.sync.archiveScheduleConflict(input.file, input.reason);
    return true;
  },
  syncConflictObsolete: (ctx, _payload, body) =>
    ctx.ops.sync.isObsoleteConflict(body.conflict as Parameters<typeof ctx.ops.sync.isObsoleteConflict>[0]),
  syncConflictResolutions: (ctx, _payload, body) => {
    const items = Array.isArray(body.items)
      ? (body.items as Array<{ file: string; detail: Parameters<typeof ctx.ops.sync.syncDecisionFor>[0] }>)
      : [];
    return Object.fromEntries(
      items
        .filter(item => isConflictFile(item.file))
        .map(item => [
          item.file,
          {
            resolution:
              ctx.ops.sync.syncDecisionFor(item.detail) ?? ctx.repository.getSetting(conflictResolutionKey(item.file)),
            dispute: ctx.ops.sync.syncDecisionDispute(item.detail),
          },
        ]),
    );
  },
  syncResolveConflict: (ctx, payload) => {
    const input = readSyncResolveConflict(payload);
    const result = ctx.ops.sync.resolveSyncConflict(input.file, input.conflict, input.choice);
    ctx.study.invalidate();
    return result;
  },
  syncDecisions: ctx => ctx.ops.sync.collectSyncDecisions(),
  syncApplyDecisions: (ctx, _payload, body) => {
    const result = ctx.ops.sync.applySyncDecisions(
      body.decisions as Parameters<typeof ctx.ops.sync.applySyncDecisions>[0],
    );
    ctx.study.invalidate();
    return result;
  },
  syncLegacyDecisions: ctx => ctx.repository.sync.listLegacyDecisions(),
};
