/** 记录内容版本、接收进度和回执，应用版本并回收孤儿历史。 */
import { callRustDomain } from '../../core/rust-core';
import { applyDeletion, deletionRequest } from './content-deletion';
import { branchGuard } from './branch-restore';
import { removeStructureTarget } from './content-promotion';
import { inspectStoredVersions, fromRow } from './content-rows';
import { localClearId } from '../op-reducers';
import { t } from '../../core/i18n';
import { randomUUID } from 'node:crypto';
import type {
  Repository,
  SyncConflictItem,
  SyncStructureConflict,
  SyncStructureResolutionInput,
} from '../../core/model';
import { localContentAsset } from './content-assets';
import {
  applyContentNode,
  applyPendingContentNodes,
  applyVersion,
  placement,
  planContentAssetIds,
  type ApplyContentResult,
  type ContentJournalApplyHost,
} from './content-journal-apply';
import { buildStructureConflict } from './content-journal-conflicts';
import { applyContentReceiveWrites, planContentReceive } from './content-journal-receive-plan';
import {
  planContentListSince,
  planContentMissing,
  planContentPeerSeq,
  planContentReadVersions,
  planContentSavePeerSeq,
  planContentVersionIds,
  writeContentPeerSeq,
} from './content-journal-plan';
import {
  acknowledgeContent,
  applyContentWrites,
  planContentCapture,
  planContentEnqueue,
  planContentGarbage,
  planContentPrepare,
} from './content-journal-write-plan';
import { CONTENT_BATCH_SIZE, type ContentVersion } from './content-versions';
import {
  archiveDeletedCardConflicts,
  deleteDirtyNode,
  deletePendingNode,
  hasAnyDirtyNode,
  hasContentVersion,
  hasPendingNode,
  insertContentVersion,
  insertPendingNode,
  isDirtyNode,
  isPurgedNode,
  readDirtyNodeIds,
  readLocalVersionRow,
  readMaxContentSeq,
  readPendingNodeIds,
  writeLocalVersion,
} from '../store';

type ChoosePlan =
  | { decision: 'error'; message: string }
  | {
      decision: 'ok';
      version: ContentVersion;
      editChoice: {
        nodeId: string;
        deletionId: string;
        editId: string;
        selectedId: string;
        headId: string;
        start: string | null;
        seq: number;
        indexId: string;
      } | null;
    };

type DiscardPlan =
  | { decision: 'error'; message: string }
  | { decision: 'result'; result: ApplyContentResult }
  | { decision: 'apply'; version: ContentVersion };

type StructureResolvePlan =
  | { decision: 'error'; message: string }
  | {
      decision: 'restore-keep-deleted' | 'restore-recreate' | 'local' | 'remove';
      version: ContentVersion;
      archive: 'none' | 'after-insert' | 'before-insert';
      title: string;
      removal: 'incoming' | 'delete-subtree' | null;
    };

export class ContentJournal {
  constructor(private repository: Repository) {
    repository.transaction(() => {
      if (repository.getSetting('syncContentSequence') !== null) return;
      const seq = readMaxContentSeq(repository);
      repository.setSetting('syncContentSequence', seq);

      repository.setSetting('syncContentIndexId', randomUUID());
    });
  }

  private insert(version: ContentVersion) {
    return this.repository.transaction(() => {
      if (hasContentVersion(this.repository, version.id)) return false;
      const seq = Number(this.repository.getSetting('syncContentSequence')) + 1;
      if (!Number.isSafeInteger(seq) || seq <= 0) throw Error('内容版本序号超出范围');
      const value =
        version.value?.todoStart && localClearId(this.repository, version.nodeId)
          ? { ...version.value, todoStart: undefined }
          : version.value;
      insertContentVersion(
        this.repository,
        version.id,
        version.nodeId,
        JSON.stringify(version.parents),
        JSON.stringify(value),
        version.createdAt ?? Date.now(),
        seq,
        version.originDeviceName,
      );
      this.repository.setSetting('syncContentSequence', seq);
      return true;
    });
  }

  private queue(nodeId: string) {
    insertPendingNode(this.repository, nodeId);
  }

  private localVersion(nodeId: string): ContentVersion | null {
    const row = readLocalVersionRow(this.repository, nodeId);
    return row ? fromRow(row) : null;
  }

  private setLocalVersion(version: ContentVersion, applied: boolean) {
    writeLocalVersion(this.repository, version.nodeId, version.id, applied ? version.id : null);
    deleteDirtyNode(this.repository, version.nodeId);
  }

  private captureIfDirty(nodeId: string): ContentVersion | null {
    return isDirtyNode(this.repository, nodeId) ? this.capture(nodeId, false) : null;
  }

  private capture(nodeId: string, published: boolean): ContentVersion | null {
    return this.repository.transaction(() => {
      const plan = planContentCapture(this.repository, [nodeId], published);
      applyContentWrites(this.repository, plan.writes);
      return plan.versions[0] ?? null;
    });
  }

  enqueueUntracked(): number {
    const writes = planContentEnqueue();
    return this.repository.transaction(() => applyContentWrites(this.repository, writes).changes);
  }

  prepareFullSync(): { queued: number; captured: number; peerCursors: number } {
    let queued = 0;
    let peerCursors = 0;
    for (const write of planContentPrepare()) {
      const result = this.repository.transaction(() => applyContentWrites(this.repository, [write]));
      if (write.type === 'queueAllActiveDirty') queued = result.changes;
      else if (write.type === 'deleteAllPeerSeq') peerCursors = result.changes;
    }
    let captured = 0;
    while (hasAnyDirtyNode(this.repository)) {
      captured += this.captureDirty().length;
    }
    return { queued, captured, peerCursors };
  }

  collectGarbage(options: { olderThanMs?: number; limit?: number; requiredPeerIds?: string[] } = {}): {
    nodes: number;
    versions: number;
    skipped: string;
  } {
    return planContentGarbage(this.repository, options, () => this.indexId());
  }

  captureDirty(limit = 500): ContentVersion[] {
    return this.repository.transaction(() => {
      const nodeIds = readDirtyNodeIds(this.repository, limit).map(row => String(row.node_id));
      if (!nodeIds.length) return [];
      const plan = planContentCapture(this.repository, nodeIds);
      applyContentWrites(this.repository, plan.writes);
      return plan.versions;
    });
  }

  branchGuard(items: unknown, protectedIds: unknown) {
    return branchGuard(
      this.repository,
      items,
      protectedIds,
      id => this.inspect(id),
      id => this.readVersions([id])[0],
      (id, publish) => this.capture(id, publish),
    );
  }

  receiveDeletion(raw: unknown, restore: unknown, protectedIds?: unknown, historyDigest?: unknown) {
    const request = deletionRequest(raw, restore, historyDigest);
    const validIds =
      protectedIds === undefined || (Array.isArray(protectedIds) && protectedIds.every(id => typeof id === 'string'));
    if (!request || !validIds) throw Error(t('收到无效的卡片版本。'));
    const { nodeId } = request.deletion;
    const editing = Array.isArray(protectedIds) && protectedIds.includes(nodeId);
    return this.repository.transaction(() =>
      applyDeletion(
        this,
        this.repository,
        request,
        editing,
        () => this.localVersion(nodeId),
        () => this.captureIfDirty(nodeId),
      ),
    );
  }

  receive(versions: readonly ContentVersion[]) {
    this.repository.transaction(() => {
      applyContentReceiveWrites(this.repository, planContentReceive(this.repository, versions));
    });
  }

  listVersionIds(after: string | null = null, limit = CONTENT_BATCH_SIZE): { ids: string[]; nextAfter: string | null } {
    return planContentVersionIds(this.repository, after, limit);
  }

  indexId(): string {
    const key = 'syncContentIndexId';
    const saved = this.repository.getSetting(key);
    if (typeof saved === 'string' && saved) return saved;
    const id = randomUUID();
    this.repository.setSetting(key, id);
    return id;
  }

  listSince(
    since: number,
    limit = CONTENT_BATCH_SIZE,
  ): { entries: Array<{ id: string; seq: number }>; more: boolean; lastSeq: number } {
    return planContentListSince(this.repository, since, limit);
  }

  peerSeq(deviceId: string, indexId: string): number {
    return planContentPeerSeq(this.repository, deviceId, indexId);
  }

  savePeerSeq(deviceId: string, indexId: string, seq: number): void {
    writeContentPeerSeq(this.repository, planContentSavePeerSeq(deviceId, indexId, seq));
  }

  acknowledge(deviceId: string, indexId: string, seq: number): boolean {
    return acknowledgeContent(this.repository, deviceId, indexId, seq, () => this.indexId());
  }

  missingVersionIds(ids: readonly string[]): string[] {
    return planContentMissing(this.repository, ids);
  }

  readVersions(ids: readonly string[]): ContentVersion[] {
    return planContentReadVersions(this.repository, ids);
  }

  inspect(nodeId: string) {
    return inspectStoredVersions(this.repository, nodeId);
  }

  listConflicts(includeStructure = false): SyncConflictItem[] {
    const rows = readPendingNodeIds(this.repository);
    return rows.flatMap<SyncConflictItem>(row => {
      const nodeId = String(row.node_id);
      const { heads, missing } = this.inspect(nodeId);
      if (missing.length || !heads.length) return [];
      if (heads.length === 1) {
        const structure = includeStructure ? this.structureConflict(heads[0]) : null;
        return structure ? [structure] : [];
      }
      return [
        { kind: 'content' as const, nodeId, localVersionId: this.localVersion(nodeId)?.id ?? null, versions: heads },
      ];
    });
  }

  private structureConflict(head: ContentVersion): SyncStructureConflict | null {
    return buildStructureConflict(
      {
        repository: this.repository,
        wasPurged: nodeId => isPurgedNode(this.repository, nodeId),
        placement: (nodeId, value, storedKind) => placement(this.applyHost(), nodeId, value, storedKind),
      },
      head,
    );
  }

  resolveStructure(input: SyncStructureResolutionInput) {
    return this.repository.transaction(() => {
      const { nodeId, headId, childIds, choice } = input;
      if (!hasPendingNode(this.repository, nodeId)) throw Error(t('结构冲突已变化，请刷新后再试。'));
      this.captureIfDirty(nodeId);
      const { heads, missing } = this.inspect(nodeId);
      const conflict =
        !missing.length && heads.length === 1 && heads[0].id === headId ? this.structureConflict(heads[0]) : null;
      const plan = callRustDomain<StructureResolvePlan>('planContentStructureResolve', {
        nodeId,
        headId,
        childIds,
        choice,
        conflict: conflict
          ? {
              reason: conflict.reason,
              ids: conflict.ids,
              canKeepLocal: conflict.canKeepLocal,
              title: conflict.title,
            }
          : null,
        headValue: conflict ? (heads[0].value ?? null) : null,
        localValue:
          conflict && conflict.reason !== 'restore' && conflict.canKeepLocal && choice === 'local'
            ? (this.localVersion(nodeId)?.value ?? null)
            : null,
      });
      if (plan.decision === 'error') throw Error(t(plan.message));
      if (plan.decision === 'restore-recreate') {
        const outcome = this.applyVersion(nodeId, false, undefined, undefined, true);
        if (outcome.status === 'pending') return outcome;
        if (outcome.status !== 'applied') throw Error(t('结构冲突已变化，请刷新后再试。'));
      }
      if (plan.decision === 'restore-keep-deleted' || plan.decision === 'restore-recreate') {
        this.insert(plan.version);
        if (plan.decision === 'restore-keep-deleted') archiveDeletedCardConflicts(this.repository, nodeId);
        this.setLocalVersion(plan.version, true);
        deletePendingNode(this.repository, nodeId);
        return { status: 'applied' as const, versionId: plan.version.id, title: plan.title };
      }
      let removal: ReturnType<Repository['remove']> | undefined;
      if (plan.decision === 'remove' && conflict) {
        removal = removeStructureTarget(
          this.repository,
          heads[0],
          conflict.ids,
          plan.removal === 'delete-subtree' ? 'delete-subtree' : 'incoming',
          id => this.capture(id, false) ?? this.localVersion(id),
        );
        archiveDeletedCardConflicts(this.repository, nodeId);
      }
      this.insert(plan.version);
      this.setLocalVersion(plan.version, true);
      deletePendingNode(this.repository, nodeId);
      return { status: 'applied' as const, versionId: plan.version.id, title: plan.title, removal };
    });
  }

  choose(nodeId: string, expectedHeads: readonly string[], choice: string) {
    // 预览后刚保存的编辑独立落成版本，拒绝过期选择后刷新仍能看到它。
    this.repository.transaction(() => this.captureIfDirty(nodeId));
    return this.repository.transaction(() => {
      this.captureIfDirty(nodeId);
      const { missing, heads } = this.inspect(nodeId);
      const plan = callRustDomain<ChoosePlan>('planContentChoose', {
        nodeId,
        expectedHeads,
        choice,
        heads,
        missing,
        deviceName: this.repository.getSetting('syncDeviceName') ?? null,
        indexId: this.repository.getSetting('syncContentIndexId') ?? null,
        seq: this.repository.getSetting('syncContentSequence') ?? null,
      });
      if (plan.decision === 'error') throw Error(t(plan.message));
      if (this.insert(plan.version) && plan.editChoice) {
        const seq = Number(this.repository.getSetting('syncContentSequence'));
        this.repository.setSetting(`syncContentEditChoice:${nodeId}`, { ...plan.editChoice, seq });
      }
      this.queue(nodeId);
      return plan.version;
    });
  }

  discard(nodeId: string, expectedHeads?: readonly string[]): ApplyContentResult {
    if (expectedHeads) this.repository.transaction(() => this.captureIfDirty(nodeId));
    return this.repository.transaction(() => {
      this.captureIfDirty(nodeId);
      const { heads, missing } = this.inspect(nodeId);
      const current = heads.length && !missing.length ? this.repository.getNode(nodeId) : null;
      const plan = callRustDomain<DiscardPlan>('planContentDiscard', {
        nodeId,
        expectedHeads: expectedHeads ?? null,
        heads,
        missing,
        current: current ? { hasChildren: current.hasChildren } : null,
        now: Date.now(),
      });
      if (plan.decision === 'error') throw Error(t(plan.message));
      if (plan.decision === 'result') return plan.result;
      this.insert(plan.version);
      return this.apply(nodeId);
    });
  }

  private missingAttachments(content: string, answer: string): string[] {
    return planContentAssetIds(content, answer).filter(id => !localContentAsset(this.repository, id));
  }

  private applyHost(): ContentJournalApplyHost {
    return {
      repository: this.repository,
      indexId: () => this.indexId(),
      captureIfDirty: nodeId => this.captureIfDirty(nodeId),
      insert: version => this.insert(version),
      inspect: nodeId => this.inspect(nodeId),
      localVersion: nodeId => this.localVersion(nodeId),
      setLocalVersion: (version, confirmed = false) => this.setLocalVersion(version, confirmed),
      missingAttachments: (content, answer) => this.missingAttachments(content, answer),
    };
  }

  apply(nodeId: string, editing = false, chosenDeletion?: string): ApplyContentResult {
    return applyContentNode(this.applyHost(), nodeId, editing, chosenDeletion);
  }

  applyPending(protectedIds: ReadonlySet<string> = new Set()): Array<{ nodeId: string; result: ApplyContentResult }> {
    return applyPendingContentNodes(this.applyHost(), protectedIds);
  }

  private applyVersion(
    nodeId: string,
    editing: boolean,
    deferrableSources?: ReadonlySet<string>,
    deferredSources?: Set<string>,
    allowPurged = false,
  ): ApplyContentResult {
    return applyVersion(this.applyHost(), nodeId, editing, deferrableSources, deferredSources, allowPurged);
  }
}
