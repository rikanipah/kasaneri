/** 读写目录树节点与卡片内容、指纹投影及父子结构变更。 */
import { creationTitle, importTitles } from '../blank-title';
import { t } from '../../core/i18n';
import { newCardId } from '../card-ids';
import { randomBytes } from 'node:crypto';
import { containerName, moveContainerName, type NameUndo } from './container-name';
import { studyReady } from '../../core/image-occlusion';
import { highlightOfKind, makeAnchor } from '../../content/anchors';
import type { AttachmentDocument, CardDocuments } from '../../core/attachment-document';
import { projectStoredDocuments, storeDocuments } from '../../content/document';
import { AnchorRepository } from './anchor-repo';
import { syncNodeAssets } from './asset-repo';
import { flushFtsDirty, ftsIndexSync } from '../fts-sync';
import {
  fingerprint,
  cardTagsOp,
  childrenOp,
  ensureDefaultFolderOp,
  getNodeForEditorOp,
  getNodeOp,
  hasUnindexedFtsOp,
  importDataOp,
  diaryChildId,
  infoOp,
  listFoldersOp,
  material,
  metadataColumns,
  nodeColumns,
  pathOp,
  searchNodesOp,
  treeColumns,
  treeMetadataColumns,
  undoCreationOp,
} from './node-queries';
import type {
  Anchor,
  ChildrenPage,
  CreateInput,
  DirectedHighlightInput,
  HighlightPasteInput,
  HighlightPasteResult,
  HighlightPasteUndo,
  Material,
  NodeInput,
  NodeMetadata,
  SaveInput,
  TreeNode,
} from '../../core/model';
import * as defOps from './default-container-ops';
import { DEFAULT_PRIORITY } from '../../core/priority-queue';
import type { SqlCore } from '../connection';
import { attachedDefaultFolder } from './trash-clear';

const protectedTodoFolder = (sql: SqlCore, id: string) => id === 'folder:unfiled' || !!attachedDefaultFolder(sql, id);

// 文件夹保持原编码，只有卡片使用共享核心的用途码。
let lastIdStamp = 0;
let lastIdSuffix = 0;
function nextFolderId(): string {
  const stamp = Math.max(Date.now(), lastIdStamp);
  lastIdSuffix =
    stamp === lastIdStamp && lastIdSuffix < 9_999_999_999_999 ? lastIdSuffix + 1 : randomBytes(5).readUIntBE(0, 5);
  lastIdStamp = stamp;
  return String(stamp) + String(lastIdSuffix).padStart(13, '0');
}

export { fingerprint, material, metadataColumns, nodeColumns, treeColumns, treeMetadataColumns };

export class NodeRepository {
  private readonly anchorRepo: AnchorRepository;
  constructor(
    private readonly sql: SqlCore,
    private readonly hasAscendingPriority: () => boolean,
  ) {
    this.anchorRepo = new AnchorRepository({
      sql: this.sql,
      getNode: id => this.getNode(id),
      save: input => this.save(input),
      move: (id, parentId, restore, peerId, allowCardParent) =>
        this.move(id, parentId, restore, peerId, allowCardParent),
    });
  }

  setAnchor(input: {
    id: string;
    from: number;
    to: number;
    sourceId?: string;
    sourceRevision?: number;
    section?: 'question' | 'answer';
    directoryScope?: 'parent' | 'child' | 'sibling';
  }) {
    return this.anchorRepo.setAnchor(input);
  }
  anchors(id: string) {
    return this.anchorRepo.anchors(id);
  }
  setDirectedHighlight(input: DirectedHighlightInput) {
    return this.anchorRepo.setDirectedHighlight(input);
  }
  removeHighlight(input: { id: string; sourceId?: string; prerequisite?: true }) {
    return this.anchorRepo.removeHighlight(input);
  }
  pasteHighlight(input: HighlightPasteInput): HighlightPasteResult {
    return this.anchorRepo.pasteHighlight(input);
  }
  undoHighlightPaste(undo: HighlightPasteUndo): { revision: number; document: AttachmentDocument } {
    return this.anchorRepo.undoHighlightPaste(undo);
  }

  insert(node: NodeInput, documents?: CardDocuments, systemFolderId?: string): void {
    const now = new Date().toISOString();
    const body = storeDocuments(node.content, node.answer, documents);
    this.sql
      .query(`INSERT INTO nodes(id,parent_id,source_id,kind,title,content,answer,content_objects,answer_objects,anchor,position,metadata,created_at,updated_at,folder_id,priority,study_ready,push_ready)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        node.id,
        node.parentId,
        node.sourceId,
        node.kind,
        node.title,
        body.content,
        body.answer,
        body.content_objects,
        body.answer_objects,
        node.anchor ? JSON.stringify(node.anchor) : null,
        node.position,
        JSON.stringify(node.metadata || {}),
        now,
        now,
        node.folderId || null,
        node.priority ?? null,
        studyReady(node.kind),
        studyReady(node.kind),
      );
    ftsIndexSync(this.sql, node.id);
    syncNodeAssets(this.sql, node.id, body);
    if (node.kind === 'material') this.ensureSystemCard(node.id, systemFolderId);
  }

  ensureDefaultFolder(exclude?: string): string {
    return ensureDefaultFolderOp(this.sql, exclude);
  }

  importData(nodes: NodeInput[], origin: string): number {
    const insert = (node: NodeInput) => this.insert(node);
    const write = this.hasAscendingPriority() ? importTitles(this.sql, nodes, insert) : insert;
    return importDataOp(this.sql, write, nodes, origin);
  }
  children(input: {
    parentId?: string | null;
    cursor?: { position: number; id: string } | null;
    limit?: number;
  }): ChildrenPage {
    return childrenOp(this.sql, input);
  }
  getNode(id: string, includeDeleted = false): Material | null {
    return getNodeOp(this.sql, id, includeDeleted);
  }
  getNodeForEditor(id: string): Material | null {
    return getNodeForEditorOp(this.sql, id);
  }
  path(id: string): TreeNode[] {
    return pathOp(this.sql, id);
  }

  save(input: SaveInput): { revision: number } {
    return this.sql.transaction(() => {
      if (typeof input.content !== 'string' || typeof input.answer !== 'string') throw Error(t('无效正文。'));
      const needAnchors = Boolean(input.anchors?.length) || this.anchorRepo.hasSourceAnchors(input.id);
      const previous = needAnchors ? this.getNode(input.id) : null;
      const body = storeDocuments(input.content, input.answer, input.documents);
      const { content, answer } = projectStoredDocuments(body);
      const result = this.sql
        .query(`UPDATE nodes SET content=?,answer=?,content_objects=?,answer_objects=?,revision=revision+1,updated_at=?,
        study_ready=1,push_ready=1
        WHERE id=? AND revision=? AND kind!='folder' AND deleted_at IS NULL`)
        .run(
          body.content,
          body.answer,
          body.content_objects,
          body.answer_objects,
          new Date().toISOString(),
          input.id,
          input.revision,
        );
      if (!result.changes) throw Error(t('这篇卡片已在其他位置修改。当前编辑仍在窗口里，请复制内容后重新打开。'));
      ftsIndexSync(this.sql, input.id);
      syncNodeAssets(this.sql, input.id, body);

      const applied =
        previous && input.anchors?.length
          ? this.anchorRepo.applyAnchorRanges(previous, content, answer, input.anchors)
          : new Set<string>();

      if (previous)
        this.anchorRepo.remapChildAnchors(input.id, previous.content, content, previous.answer, answer, applied);
      return { revision: input.revision + 1 };
    });
  }

  writeSyncedNode(node: NodeInput, current: Material | null, restore = false): void {
    if (!current) {
      this.insert(node);
      if (node.kind !== 'folder') this.sql.setSetting('studySeededV3', false);
      return;
    }
    const { content, answer } = node,
      body = storeDocuments(content, answer);
    const changed = this.sql
      .query(`UPDATE nodes SET kind=?,parent_id=?,source_id=?,title=?,content=?,answer=?,content_objects=?,answer_objects=?,anchor=?,
      position=?,priority=?,revision=revision+1,updated_at=?,deleted_at=NULL,study_ready=?,push_ready=?
      WHERE id=? AND kind=? AND revision=? AND deleted_at IS ${restore ? 'NOT ' : ''}NULL`)
      .run(
        node.kind,
        node.parentId,
        node.sourceId,
        node.title,
        body.content,
        body.answer,
        body.content_objects,
        body.answer_objects,
        node.anchor ? JSON.stringify(node.anchor) : null,
        node.position,
        node.priority ?? null,
        new Date().toISOString(),
        studyReady(node.kind),
        studyReady(node.kind),
        node.id,
        current.kind,
        current.revision,
      );
    if (!changed.changes) throw Error(t('卡片已变更，请重新检查同步版本。'));
    ftsIndexSync(this.sql, node.id);
    syncNodeAssets(this.sql, node.id, body);
    const folderId = node.folderId ?? null;
    if (current.kind !== 'folder' && current.folderId !== folderId) this.updateBranchFolder(node.id, folderId);

    if (current.kind !== 'folder') {
      const stored = projectStoredDocuments(body);
      this.anchorRepo.remapChildAnchors(node.id, current.content, stored.content, current.answer, stored.answer);
    }
    if (current.kind !== node.kind) {
      this.resetStudyForKindChange(node.id);
      this.sql.setSetting('studySeededV3', false);
    } else if (node.kind === 'material') this.ensureSystemCard(node.id);
    if (restore)
      this.sql.query('UPDATE trash SET restored_at=? WHERE node_id=? AND purged_at IS NULL').run(Date.now(), node.id);
  }

  private ensureSystemCard(id: string, explicitFolderId?: string): void {
    defOps.ensureSystemCardOp(this.sql, id, explicitFolderId);
  }

  resetStudyForKindChange(id: string): void {
    this.ensureSystemCard(id);
    // 仅从复习退出的卡回到待办，待办内改型保持原开关，留存判断不恢复推送。
    this.sql
      .query(`UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?1
        AND EXISTS(SELECT 1 FROM review_cards WHERE node_id=?1 AND enabled=1)
        AND NOT EXISTS(SELECT 1 FROM node_tags WHERE node_id=?1 AND tag='hold')`)
      .run(id);
    this.sql.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
  }

  setNodeMetadata(id: string, patch: NodeMetadata): Material | null {
    const node = this.getNode(id);
    if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
    const merged = { ...(node.metadata || {}), ...patch };
    this.sql
      .query('UPDATE nodes SET metadata=?,updated_at=? WHERE id=? AND deleted_at IS NULL')
      .run(JSON.stringify(merged), new Date().toISOString(), id);
    return this.getNode(id);
  }

  create(
    input: CreateInput,
    onCreated?: (node: Material) => void,
    diary = false,
  ): { node: Material; undoable: boolean } {
    if (!['folder', 'topic', 'material', 'cloze'].includes(input.kind)) throw Error(t('类型无效。'));
    return this.sql.transaction(() => {
      const parent = input.parentId ? this.getNode(input.parentId) : null;
      if (input.parentId && !parent) throw Error(t('父级已删除。'));
      if (input.kind !== 'folder' && !parent) throw Error(t('请先在文件夹内新建主题或卡片。'));
      if (input.kind === 'folder' && parent && parent.kind !== 'folder') throw Error(t('子文件夹只能建立在文件夹内。'));
      let content = '',
        answer = '',
        anchor: Anchor | null = null,
        sourceId: string | null = null;
      const excerpt = input.kind === 'material' || input.kind === 'cloze' || input.kind === 'topic';
      if (excerpt && input.from !== undefined && input.to !== undefined && input.to > input.from) {
        const origin = input.sourceId ? this.getNode(input.sourceId) : parent;
        if (!origin || origin.kind === 'folder' || origin.revision !== input.revision)
          throw Error(t('来源正文已改变，请重新选择。'));
        const section = input.section || 'question';
        const source = section === 'answer' ? origin.answer : origin.content;
        const from = input.from,
          to = input.to;
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to > source.length)
          throw Error(t('选区无效。'));
        const selected = source.slice(from, to);
        if (!selected.trim()) throw Error(t('选区为空。'));
        anchor = {
          ...makeAnchor(source, from, to, origin.kind === 'cloze' || section === 'answer' ? section : undefined),
          highlight: highlightOfKind(input.kind),
        };
        if (origin.kind !== 'cloze' || section === 'answer' || input.prerequisite) sourceId = origin.id;
        else anchor = null;

        content = selected;
      }

      if (input.content !== undefined) content = input.content;
      if (input.answer !== undefined) answer = input.answer;

      const title = creationTitle(this.sql, input, content, this.hasAscendingPriority());
      const resolvedTitle = input.kind === 'folder' ? this.uniqueFolderTitle(parent?.id || null, title) : title;
      const node = this.insertNew(
        {
          parentId: parent?.id || null,
          sourceId,
          kind: input.kind,
          title: resolvedTitle,
          content,
          answer,
          anchor,
          folderId: input.kind === 'folder' ? null : parent!.kind === 'folder' ? parent!.id : parent!.folderId,
        },
        input.documents,
        input.wrapId,
        input.systemFolderId,
        diary,
      );
      onCreated?.(node);
      return { node, undoable: true };
    });
  }

  createImageOcclusionCard(source: Material, title: string, content: string, anchor: Anchor): Material {
    return this.insertNew({
      parentId: source.id,
      sourceId: source.id,
      kind: 'cloze',
      title,
      content,
      answer: '',
      anchor: source.kind === 'cloze' ? null : anchor,
      folderId: source.folderId,
    });
  }

  private insertNew(
    input: Omit<NodeInput, 'id' | 'position'>,
    documents?: CardDocuments,
    wrapId?: string,
    systemFolderId?: string,
    diary = false,
  ): Material {
    const id = input.kind === 'folder' ? nextFolderId() : newCardId(diary);
    const position = Number(this.sql.query('SELECT COALESCE(MAX(position),0)+1 AS next FROM nodes').get()!.next);
    const priority =
      this.hasAscendingPriority() && input.kind !== 'folder' ? (input.priority ?? DEFAULT_PRIORITY) : input.priority;
    this.insert({ ...input, id, position, priority }, documents, systemFolderId);
    if (input.kind !== 'folder') this.sql.setSetting('studySeededV3', false);
    this.sql
      .query('INSERT INTO creation_undo VALUES(?,?,?,?,NULL)')
      .run(
        id,
        input.parentId,
        fingerprint(input.content, input.answer, wrapId),
        input.anchor ? JSON.stringify(input.anchor) : null,
      );
    return this.getNode(id)!;
  }

  diaryChild(parentId: string | null, title: string, kind?: 'folder' | 'topic'): Material | null {
    const id = diaryChildId(this.sql, parentId, title, kind);
    return id ? this.getNode(id) : null;
  }
  /** 同一父级下的文件夹按统一重名规则顺延；卡片允许同名，不走此函数。 */
  uniqueFolderTitle(parentId: string | null, base: string, excludeId?: string): string {
    return containerName(this.sql, 'nodes', parentId, base, excludeId);
  }

  rename(id: string, title: string): void {
    const next = title?.trim();
    if (!next) throw Error(t('名称不能为空。'));
    if (protectedTodoFolder(this.sql, id)) throw Error(t('默认文件夹不能重命名。'));
    const row = this.sql.query('SELECT kind, parent_id FROM nodes WHERE id=? AND deleted_at IS NULL').get(id) as
      | { kind: string; parent_id: string | null }
      | undefined;
    if (!row) throw Error(t('项目已删除。'));
    const resolved = row.kind === 'folder' ? this.uniqueFolderTitle(row.parent_id, next, id) : next;
    this.sql
      .query('UPDATE nodes SET title=?,updated_at=? WHERE id=? AND deleted_at IS NULL')
      .run(resolved, new Date().toISOString(), id);
    ftsIndexSync(this.sql, id);
  }
  move(
    id: string,
    parentId: string | null,
    restore?: { expectedParentId: string | null; nameUndo?: NameUndo; removingParent?: boolean },
    peerId?: string,
    allowCardParent = false,
  ): NameUndo | undefined {
    return this.sql.transaction(() => {
      const node = this.getNode(id),
        target = parentId ? this.getNode(parentId) : null;

      if (!node || (!target && parentId)) throw Error(t('目标位置不存在。'));
      if (!restore && protectedTodoFolder(this.sql, id)) throw Error(t('默认文件夹不能移动。'));
      if (restore && node.parentId !== restore.expectedParentId) throw Error(t('卡片位置已变化，无法撤销这次移动。'));
      const peer = peerId ? this.getNode(peerId) : null;
      if (peerId && (!peer || peer.parentId !== parentId || peer.id === id)) throw Error(t('目标位置不存在。'));
      if (target && target.kind !== 'folder' && (node.kind === 'folder' || (!restore && !peer && !allowCardParent)))
        throw Error(t('只能移动到文件夹里。'));
      if (id === parentId || (parentId && this.path(parentId).some(ancestor => ancestor.id === id)))
        throw Error(t('无法移动到自身或自己的下级。'));
      const renamed =
        node.kind === 'folder'
          ? moveContainerName(this.sql, 'nodes', node, parentId, restore?.nameUndo, restore?.removingParent)
          : undefined;
      this.sql
        .query('UPDATE nodes SET parent_id=?,updated_at=? WHERE id=?')
        .run(parentId, new Date().toISOString(), id);
      if (node.kind !== 'folder')
        this.updateBranchFolder(id, target?.kind === 'folder' ? target.id : (target?.folderId ?? null));
      return renamed;
    });
  }
  placeSiblings(
    parentId: string | null,
    ids: string[],
    peerId: string,
    after: boolean,
  ): Array<{ id: string; before: number; after: number }> {
    if (ids.some(id => protectedTodoFolder(this.sql, id))) throw Error(t('默认文件夹不能移动。'));
    const siblings = this.sql
      .query(`SELECT id,position FROM nodes
      WHERE parent_id IS ? AND deleted_at IS NULL ORDER BY position,id`)
      .all(parentId) as Array<{ id: string; position: number }>;
    const moved = new Set(ids);
    const ordered = siblings.filter(node => !moved.has(node.id));
    const peer = ordered.findIndex(node => node.id === peerId);
    if (peer < 0) throw Error(t('目标位置不存在。'));
    const byId = new Map(siblings.map(node => [node.id, node]));
    ordered.splice(peer + Number(after), 0, ...ids.map(id => byId.get(id)!));
    let previous = Number.MIN_SAFE_INTEGER;
    return ordered.flatMap((node, index) => {
      const position = Math.max(siblings[index].position, previous + 1);
      previous = position;
      if (position === node.position) return [];
      this.sql.query('UPDATE nodes SET position=? WHERE id=?').run(position, node.id);
      return [{ id: node.id, before: node.position, after: position }];
    });
  }
  private updateBranchFolder(id: string, folderId: string | null): void {
    this.sql
      .query(`WITH RECURSIVE branch(id) AS(SELECT ? UNION ALL SELECT n.id FROM nodes n JOIN branch b ON n.parent_id=b.id)
      UPDATE nodes SET folder_id=? WHERE id IN(SELECT id FROM branch)`)
      .run(id, folderId);
  }
  undoCreation(id: string) {
    return undoCreationOp(this.sql, id, (child, parent) => this.move(child, parent, { expectedParentId: id }));
  }
  search(query: string, kind?: 'cloze' | 'material'): TreeNode[] {
    return searchNodesOp(this.sql, query, kind, () => flushFtsDirty(this.sql));
  }
  folders(): Array<{ id: string; title: string; parentId: string | null }> {
    return listFoldersOp(this.sql);
  }
  info(): { count: number; import: unknown; schemaVersion: number } {
    return infoOp(this.sql);
  }
  hasUnindexedFts(): boolean {
    return hasUnindexedFtsOp(this.sql);
  }
  cardTags(nodeId: string): string[] {
    return cardTagsOp(this.sql, nodeId);
  }
}
