/** 记录内容版本、接收进度和回执，应用版本并回收孤儿历史。 */
import { applyDeletion, deletionRequest } from './content-deletion';
import { rememberEditChoice } from './content-edit-choice';
import { removeStructureTarget } from './content-promotion';
import { fromRow, versionIdBatch } from './content-rows';
import { captureAdjustment } from './content-adjustment';
import { captureTodoStart, captureTransition, localClearId } from '../op-reducers';
import { t } from '../../core/i18n';
import { randomUUID } from 'node:crypto';
import type {
  Repository,
  Anchor,
  NodeKind,
  SyncConflictItem,
  SyncStructureConflict,
  SyncStructureResolutionInput,
} from '../../core/model';
import { projectStoredDocuments, type StoredDocuments } from '../../content/document';
import { localContentAsset } from './content-assets';
import {
  applyContentNode,
  applyPendingContentNodes,
  applyVersion,
  collectJournalGarbage,
  placement,
  type ApplyContentResult,
  type ContentJournalApplyHost,
} from './content-journal-apply';
import { buildStructureConflict } from './content-journal-conflicts';
import {
  CONTENT_BATCH_SIZE,
  assertConflictHeads,
  capturePriorityForScale,
  contentVersionCandidates,
  inspectVersionGraph,
  isVersionId,
  makeContentVersion,
  matchesCapturedContent,
  pickConflictHead,
  validateContentVersion,
  type CardContent,
  type ContentVersion,
  type VersionTopology,
} from './content-versions';
import {
  deleteAllPeerSeq,
  deleteDirtyNode,
  deletePendingNode,
  enqueueUntrackedDirty,
  findMissingVersionIds,
  hasAnyDirtyNode,
  hasContentVersion,
  hasPendingNode,
  insertContentVersion,
  insertPendingNode,
  isDirtyNode,
  isPurgedNode,
  publishConfirmedVersions,
  queueAllActiveDirty,
  readAckReceipts,
  readDirtyNodeIds,
  readLocalVersionRow,
  readMaxContentSeq,
  readNodeContentRow,
  readPendingNodeIds,
  readPeerSeqRow,
  readVersionGraph,
  readVersionIdsAfter,
  readVersionsByIds,
  readVersionsSince,
  updateAppliedVersion,
  writeLocalVersion,
  writePeerSeq,
} from '../store';

type ContentRow = StoredDocuments & {
  kind: NodeKind;
  parent_id: string | null;
  source_id: string | null;
  title: string;
  anchor: string | null;
  position: number;
  priority: number | null;
  deleted_at: string | null;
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
    const db = this.repository;
    const row = readNodeContentRow<ContentRow>(db, nodeId);
    const value: CardContent | null =
      row && !row.deleted_at
        ? {
            kind: row.kind,
            parentId: row.parent_id,
            sourceId: row.source_id,
            title: row.title,
            ...projectStoredDocuments(row),
            anchor: row.anchor ? (JSON.parse(row.anchor) as Anchor) : null,
            position: row.position,
            ...capturePriorityForScale(row.priority, db.ascendingTodoPriority),
            ...captureAdjustment(db, nodeId, row.priority),
            ...(row.kind === 'folder' ? {} : captureTodoStart(db, nodeId)),
            ...captureTransition(db, nodeId, row.kind),
          }
        : null;
    const before = this.localVersion(nodeId);
    if (before && matchesCapturedContent(nodeId, before, value)) {
      deleteDirtyNode(db, nodeId);
      if (published) updateAppliedVersion(db, nodeId, before.id);
      return null;
    }
    const version = makeContentVersion(nodeId, before ? [before.id] : [], value, Date.now());
    this.insert(version);
    this.setLocalVersion(version, published || !before);
    return version;
  }

  enqueueUntracked(): number {
    return this.repository.transaction(() => enqueueUntrackedDirty(this.repository));
  }

  prepareFullSync(): { queued: number; captured: number; peerCursors: number } {
    const queued = this.repository.transaction(() => queueAllActiveDirty(this.repository));
    const peerCursors = this.repository.transaction(() => deleteAllPeerSeq(this.repository));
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
    return collectJournalGarbage(this.applyHost(), options);
  }

  captureDirty(limit = 500): ContentVersion[] {
    return this.repository.transaction(() => {
      const changed: ContentVersion[] = [];
      for (const row of readDirtyNodeIds(this.repository, limit)) {
        const version = this.capture(String(row.node_id), false);
        if (version) changed.push(version);
      }
      return changed;
    });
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
      for (const version of versions) {
        validateContentVersion(version);
        if (!contentVersionCandidates(version.nodeId, version.parents, version.value).includes(version.id))
          throw Error(t('卡片版本与校验值不一致。'));
        if (this.insert(version)) this.queue(version.nodeId);
      }
    });
  }

  listVersionIds(after: string | null = null, limit = CONTENT_BATCH_SIZE): { ids: string[]; nextAfter: string | null } {
    if ((after !== null && !isVersionId(after)) || !Number.isInteger(limit) || limit < 1 || limit > CONTENT_BATCH_SIZE)
      throw Error(t('卡片版本分页参数无效。'));
    const rows = readVersionIdsAfter(this.repository, after ?? '', limit + 1);
    const ids = rows.slice(0, limit).map(row => String(row.version_id));
    return { ids, nextAfter: rows.length > limit ? ids[ids.length - 1] : null };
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
    const floor = Number.isSafeInteger(since) && since > 0 ? since : 0;
    if (!Number.isInteger(limit) || limit < 1 || limit > CONTENT_BATCH_SIZE) throw Error(t('卡片版本分页参数无效。'));
    const rows = readVersionsSince(this.repository, floor, limit + 1);
    const entries = rows.slice(0, limit).map(row => ({ id: String(row.version_id), seq: Number(row.seq) }));
    return { entries, more: rows.length > limit, lastSeq: entries.length ? entries[entries.length - 1].seq : floor };
  }

  peerSeq(deviceId: string, indexId: string): number {
    const row = readPeerSeqRow(this.repository, deviceId);
    return row && String(row.index_id) === indexId ? Number(row.seq) || 0 : 0;
  }

  savePeerSeq(deviceId: string, indexId: string, seq: number): void {
    if (!deviceId || !indexId || !Number.isSafeInteger(seq) || seq < 0) return;
    writePeerSeq(this.repository, deviceId, indexId, seq);
  }

  acknowledge(deviceId: string, indexId: string, seq: number): boolean {
    if (
      !deviceId ||
      deviceId.length > 200 ||
      indexId !== this.indexId() ||
      !Number.isSafeInteger(seq) ||
      seq < 0 ||
      seq > Number(this.repository.getSetting('syncContentSequence'))
    )
      return false;
    const key = 'syncContentAck:' + deviceId;
    const previous = this.repository.getSetting(key) as { indexId?: string; seq?: number } | null;
    if (!(previous?.indexId === indexId && Number(previous.seq) >= seq))
      this.repository.setSetting(key, { indexId, seq });
    this.confirmPublished();
    return true;
  }

  private confirmPublished() {
    const indexId = this.indexId();
    const rows = readAckReceipts(this.repository);
    if (!rows.length) return;
    let confirmed = Number.POSITIVE_INFINITY;
    for (const row of rows) {
      let receipt: { indexId?: string; seq?: number } | null = null;
      try {
        receipt = JSON.parse(String(row.value));
      } catch {
        receipt = null;
      }
      if (!receipt || receipt.indexId !== indexId || !Number.isSafeInteger(receipt.seq)) return;
      confirmed = Math.min(confirmed, Number(receipt.seq));
    }
    if (!Number.isFinite(confirmed) || confirmed <= 0) return;
    publishConfirmedVersions(this.repository, confirmed);
  }

  missingVersionIds(ids: readonly string[]): string[] {
    return findMissingVersionIds(this.repository, versionIdBatch(ids)).map(row => String(row.id));
  }

  readVersions(ids: readonly string[]): ContentVersion[] {
    return readVersionsByIds(this.repository, versionIdBatch(ids)).map(fromRow);
  }

  private versionGraph(nodeId: string): VersionTopology[] {
    return readVersionGraph(this.repository, nodeId).map(row => ({
      id: String(row.version_id),
      nodeId: String(row.node_id),
      parents: JSON.parse(String(row.parents || '[]')) as string[],
      createdAt: Number(row.created_at),
    }));
  }

  inspect(nodeId: string) {
    const { missing, headIds } = inspectVersionGraph(nodeId, this.versionGraph(nodeId));
    const heads = this.readVersions(headIds)
      .map(version => {
        const expected = makeContentVersion(nodeId, version.parents, version.value, version.createdAt);

        if (
          expected.id !== version.id &&
          !contentVersionCandidates(nodeId, version.parents, version.value).includes(version.id)
        )
          throw Error(t('卡片版本与校验值不一致。'));
        return expected.id === version.id ? expected : { ...expected, id: version.id };
      })
      .sort((left, right) => left.id.localeCompare(right.id));
    return { missing, heads };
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
      if (!conflict) throw Error(t('结构冲突已变化，请刷新后再试。'));
      if (conflict.reason === 'restore') {
        if (childIds.length || (choice !== 'keep-deleted' && choice !== 'recreate')) throw Error(t('无效的冲突选择。'));
        if (choice === 'recreate') {
          const outcome = this.applyVersion(nodeId, false, undefined, undefined, true);
          if (outcome.status === 'pending') return outcome;
          if (outcome.status !== 'applied') throw Error(t('结构冲突已变化，请刷新后再试。'));
        }
        const version = makeContentVersion(nodeId, [headId], choice === 'recreate' ? heads[0].value : null);
        this.insert(version);
        this.setLocalVersion(version, true);
        deletePendingNode(this.repository, nodeId);
        return { status: 'applied' as const, versionId: version.id, title: conflict.title };
      }
      if (!conflict.canKeepLocal || (choice !== 'local' && choice !== 'incoming' && choice !== 'delete-subtree'))
        throw Error(t('无效的冲突选择。'));
      let value: CardContent | null = null;
      let removal: ReturnType<Repository['remove']> | undefined;
      if (choice === 'local') {
        value = this.localVersion(nodeId)?.value ?? null;
        if (!value) throw Error(t('结构冲突已变化，请刷新后再试。'));
      } else {
        const expected = new Set(childIds);
        if (
          conflict.reason !== 'children' ||
          expected.size !== conflict.ids.length ||
          conflict.ids.some(id => !expected.has(id))
        )
          throw Error(t('结构冲突已变化，请刷新后再试。'));
        removal = removeStructureTarget(
          this.repository,
          heads[0],
          conflict.ids,
          choice,
          id => this.capture(id, false) ?? this.localVersion(id),
        );
      }
      const version = makeContentVersion(nodeId, [headId], value);
      this.insert(version);
      this.setLocalVersion(version, true);
      deletePendingNode(this.repository, nodeId);
      return { status: 'applied' as const, versionId: version.id, title: conflict.title, removal };
    });
  }

  choose(nodeId: string, expectedHeads: readonly string[], choice: string) {
    // 预览后刚保存的编辑独立落成版本，拒绝过期选择后刷新仍能看到它。
    this.repository.transaction(() => this.captureIfDirty(nodeId));
    return this.repository.transaction(() => {
      this.captureIfDirty(nodeId);
      const { missing, heads } = this.inspect(nodeId);
      const selected = pickConflictHead(heads, missing, expectedHeads, choice);
      const version = makeContentVersion(nodeId, heads.map(head => head.id).sort(), selected.value);
      if (this.insert(version)) rememberEditChoice(this.repository, heads, version, selected.id);
      this.queue(nodeId);
      return version;
    });
  }

  discard(nodeId: string, expectedHeads?: readonly string[]): ApplyContentResult {
    if (expectedHeads) this.repository.transaction(() => this.captureIfDirty(nodeId));
    return this.repository.transaction(() => {
      this.captureIfDirty(nodeId);
      const { heads, missing } = this.inspect(nodeId);
      if (expectedHeads || heads.length > 1) assertConflictHeads(heads, missing, expectedHeads ?? []);
      if (missing.length) return { status: 'pending', reason: 'history', ids: missing };
      if (!heads.length) return { status: 'empty' };
      const current = this.repository.getNode(nodeId);
      if (nodeId === 'folder:unfiled' || current?.hasChildren)
        return { status: 'pending', reason: 'children', ids: [] };
      this.insert(
        makeContentVersion(
          nodeId,
          heads.map(head => head.id),
          null,
          Date.now(),
        ),
      );
      return this.apply(nodeId);
    });
  }

  private missingAttachments(content: string, answer: string): string[] {
    const ids = new Set(
      [
        ...content.matchAll(/\[\[asset:([a-f0-9]{64})(?=\||\]\])/gu),
        ...answer.matchAll(/\[\[asset:([a-f0-9]{64})(?=\||\]\])/gu),
      ].map(match => match[1]),
    );
    return [...ids].filter(id => !localContentAsset(this.repository, id)).sort();
  }

  private applyHost(): ContentJournalApplyHost {
    return {
      repository: this.repository,
      indexId: () => this.indexId(),
      captureIfDirty: nodeId => this.captureIfDirty(nodeId),
      inspect: nodeId => this.inspect(nodeId),
      localVersion: nodeId => this.localVersion(nodeId),
      setLocalVersion: (version, confirmed = false) => this.setLocalVersion(version, confirmed),
      missingAttachments: (content, answer) => this.missingAttachments(content, answer),
    };
  }

  apply(nodeId: string, editing = false): ApplyContentResult {
    return applyContentNode(this.applyHost(), nodeId, editing);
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
