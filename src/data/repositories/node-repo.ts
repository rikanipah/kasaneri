/** 读写目录树节点与卡片内容、指纹投影及父子结构变更。 */
import { t } from '../../core/i18n';
import { createHash, randomBytes } from 'node:crypto';
import { nextUniqueTitle, titleFrom } from '../../core/card';
import { parseCardSearch, prefixClauses } from '../../core/search-filter';

import { studyReady } from '../../core/image-occlusion';
import { highlightOfKind, makeAnchor } from '../../content/anchors';
import type { AttachmentDocument, CardDocuments } from '../../core/attachment-document';
import { projectStoredDocuments, readDocuments, storeDocuments, type StoredDocuments } from '../../content/document';
import { AnchorRepository } from './anchor-repo';
import { syncNodeAssets } from './asset-repo';
import { flushFtsDirty, ftsIndexSync } from '../fts-sync';
import { latestZoneMembership, recordMemoryEvent } from '../../sync/op-reducers';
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
  SaveInput,
  TreeNode,
} from '../../core/model';
import { DEFAULT_SYSTEM_FOLDER_ID } from '../../core/model';
import type { SqlCore } from '../connection';

// 节点 ID 是「毫秒时间戳 + 13 位随机段」，复习队列按 (due_at, node_id) 排序，
// 所以同一毫秒内建的卡若随机段重摇，出场顺序就跟创建顺序无关。
// 同毫秒内改为随机段递增，ID 顺序始终等于创建顺序。
let lastIdStamp = 0;
let lastIdSuffix = 0;
function nextNodeId(): string {
  const stamp = Math.max(Date.now(), lastIdStamp);
  lastIdSuffix =
    stamp === lastIdStamp && lastIdSuffix < 9_999_999_999_999 ? lastIdSuffix + 1 : randomBytes(5).readUIntBE(0, 5);
  lastIdStamp = stamp;
  return String(stamp) + String(lastIdSuffix).padStart(13, '0');
}

// metadata 列加入公共列清单。TreeNode 类型没有 metadata 字段，多出来的值会被忽略；
// Material（getNode）会解析它，见 material()。
export const treeColumns = `n.id, n.parent_id AS parentId, n.folder_id AS folderId,n.priority,n.source_id AS sourceId, n.kind, n.title, n.position`;
export const treeMetadataColumns = `${treeColumns},
 EXISTS(SELECT 1 FROM nodes c WHERE c.parent_id=n.id AND c.deleted_at IS NULL) AS hasChildren`;
export const nodeColumns = `${treeColumns}, n.metadata`;
export const metadataColumns = `${nodeColumns},
 EXISTS(SELECT 1 FROM nodes c WHERE c.parent_id=n.id AND c.deleted_at IS NULL) AS hasChildren`;

export function material(row: any): Material | null {
  if (!row) return null;
  const { content_objects, answer_objects, ...value } = row;
  const documents = readDocuments(row);
  return {
    ...value,
    ...projectStoredDocuments(row),
    documents,
    hasChildren: Boolean(row.hasChildren),
    anchor: row.anchor ? JSON.parse(row.anchor) : null,
    metadata: row.metadata ? JSON.parse(row.metadata) : {},
  };
}

export function fingerprint(content: string, answer: string): string {
  return createHash('sha256')
    .update(JSON.stringify([content, answer]))
    .digest('hex');
}

const isPushReady = (content: string, answer: string) => (/\S/.test(content) || /\S/.test(answer) ? 1 : 0);

export class NodeRepository {
  private readonly anchorRepo: AnchorRepository;
  constructor(private readonly sql: SqlCore) {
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

  insert(node: NodeInput, documents?: CardDocuments): void {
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
        studyReady(node.kind, node.content, node.answer),
        isPushReady(node.content, node.answer),
      );
    ftsIndexSync(this.sql, node.id);
    syncNodeAssets(this.sql, node.id, body);
    if (node.kind === 'material') this.ensureSystemCard(node.id);
  }

  ensureDefaultFolder(exclude?: string): string {
    const id = exclude === 'folder:unfiled' ? 'folder:recovered' : 'folder:unfiled';

    const stored = this.sql.getSetting('studySettings') as { defaultFolderName?: string } | null;
    const title =
      id === 'folder:unfiled' ? String(stored?.defaultFolderName || t('默认')).trim() || t('默认') : t('保留的卡片');
    const position = id === 'folder:unfiled' ? -999999 : 0;
    this.sql
      .query(`INSERT INTO nodes(id,parent_id,source_id,kind,title,position,created_at,updated_at)
      VALUES(?,NULL,NULL,'folder',?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET deleted_at=NULL,parent_id=NULL,position=excluded.position,
        title=CASE WHEN trim(nodes.title)='' OR nodes.title='未归类' THEN excluded.title ELSE nodes.title END`)
      .run(id, title, position, new Date().toISOString(), new Date().toISOString());
    ftsIndexSync(this.sql, id);
    return id;
  }

  renameDefaultFolder(name: string): void {
    const title = String(name || '').trim() || t('默认');
    this.sql
      .query("UPDATE nodes SET title=?,updated_at=? WHERE id='folder:unfiled'")
      .run(title, new Date().toISOString());
    ftsIndexSync(this.sql, 'folder:unfiled');
  }

  importData(nodes: NodeInput[], origin: string): number {
    return this.sql.transaction(() => {
      if (this.sql.getSetting('importComplete')) return 0;
      const normalized = nodes.map(node => ({ ...node })),
        byId = new Map(normalized.map(node => [node.id, node]));
      for (const node of normalized) {
        if (node.kind === 'folder') {
          if (node.parentId) {
            const parent = byId.get(node.parentId) || this.getNode(node.parentId);
            if (parent?.kind !== 'folder') throw Error(t('子文件夹缺少上级文件夹。'));
          }
          node.folderId = null;
          continue;
        }
        if (!node.parentId || (!byId.has(node.parentId) && !this.getNode(node.parentId)))
          node.parentId = this.ensureDefaultFolder();
      }
      const folders = new Map<string, string>();
      for (const folder of normalized.filter(node => node.kind === 'folder')) {
        const seen = new Set<string>();
        let cursor: NodeInput | Material | undefined | null = folder;
        while (cursor) {
          if (seen.has(cursor.id)) throw Error(t('导入目录包含循环关系。'));
          seen.add(cursor.id);
          cursor = cursor.parentId ? byId.get(cursor.parentId) || this.getNode(cursor.parentId) : null;
        }
      }
      for (const node of normalized) {
        if (node.kind === 'folder') continue;
        let cursor: NodeInput | Material | undefined | null = node;
        const chain: string[] = [],
          seen = new Set<string>();
        let folder: string | undefined;
        while (cursor) {
          if (cursor.kind === 'folder') {
            folder = cursor.id;
            break;
          }
          if (folders.has(cursor.id)) {
            folder = folders.get(cursor.id);
            break;
          }
          if (seen.has(cursor.id)) throw Error(t('导入目录包含循环关系。'));
          seen.add(cursor.id);
          chain.push(cursor.id);
          cursor = cursor.parentId ? byId.get(cursor.parentId) || this.getNode(cursor.parentId) : null;
        }
        if (!folder) throw Error(t('导入卡片缺少文件夹。'));
        for (const id of chain) folders.set(id, folder);
        node.folderId = folder;
      }
      const insertedFolders = new Set<string>();
      for (const node of normalized.filter(item => item.kind === 'folder')) {
        const chain: NodeInput[] = [];
        let cursor: NodeInput | undefined = node;
        while (cursor && !insertedFolders.has(cursor.id)) {
          chain.push(cursor);
          cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
        }
        for (const folder of chain.reverse()) {
          this.insert(folder);
          insertedFolders.add(folder.id);
        }
      }
      for (const node of normalized) if (node.kind !== 'folder') this.insert(node);
      this.sql.setSetting('importComplete', { origin, count: nodes.length, at: new Date().toISOString() });
      this.sql.setSetting('studySeededV3', false);
      return nodes.length;
    });
  }

  children(input: {
    parentId?: string | null;
    cursor?: { position: number; id: string } | null;
    limit?: number;
  }): ChildrenPage {
    const parentId = input.parentId || null;
    const limit = Math.max(1, Math.min(250, input.limit || 150));
    const cursor = input.cursor;
    const predicate = cursor ? 'AND (n.position>? OR (n.position=? AND n.id>?))' : '';
    const args: any[] = [parentId];
    if (cursor) args.push(cursor.position, cursor.position, cursor.id);
    args.push(limit + 1);
    const rows = this.sql
      .query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.parent_id IS ? AND n.deleted_at IS NULL ${predicate} ORDER BY n.position,n.id LIMIT ?`)
      .all(...args);
    const more = rows.length > limit;
    const items = rows
      .slice(0, limit)
      .map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) })) as unknown as TreeNode[];
    const last = items.at(-1);
    return { items, cursor: more && last ? { position: last.position, id: last.id } : null };
  }

  getNode(id: string, includeDeleted = false): Material | null {
    return material(
      this.sql
        .query(`SELECT ${metadataColumns},n.content,n.answer,n.content_objects,n.answer_objects,n.anchor,n.revision
      FROM nodes n WHERE n.id=?${includeDeleted ? '' : ' AND n.deleted_at IS NULL'}`)
        .get(id),
    );
  }

  getNodeForEditor(id: string): Material | null {
    const row = this.sql
      .query('SELECT content,answer,content_objects,answer_objects FROM nodes WHERE id=? AND deleted_at IS NULL')
      .get(id) as StoredDocuments | undefined;
    if (row && (row.content.includes('![[asset:') || row.answer.includes('![[asset:'))) {
      const legacy = storeDocuments(row.content, row.answer);
      const stored = {
        content: row.content_objects === '[]' ? legacy.content : row.content,
        answer: row.answer_objects === '[]' ? legacy.answer : row.answer,
        content_objects: row.content_objects === '[]' ? legacy.content_objects : row.content_objects,
        answer_objects: row.answer_objects === '[]' ? legacy.answer_objects : row.answer_objects,
      };

      if (
        stored.content !== row.content ||
        stored.answer !== row.answer ||
        stored.content_objects !== row.content_objects ||
        stored.answer_objects !== row.answer_objects
      ) {
        this.sql
          .query('UPDATE nodes SET content=?,answer=?,content_objects=?,answer_objects=? WHERE id=?')
          .run(stored.content, stored.answer, stored.content_objects, stored.answer_objects, id);
        ftsIndexSync(this.sql, id);
        syncNodeAssets(this.sql, id, stored);
      }
    }
    return this.getNode(id);
  }

  path(id: string): TreeNode[] {
    const rows: TreeNode[] = [];
    const seen = new Set<string>();
    const read = (key: string) =>
      this.sql
        .query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.id=? AND n.deleted_at IS NULL`)
        .get(key) as unknown as TreeNode | undefined;
    for (let node = read(id); node; node = node.parentId ? read(node.parentId) : undefined) {
      if (seen.has(node.id)) throw Error(t('目录包含循环关系。'));
      seen.add(node.id);
      rows.unshift({ ...node, hasChildren: Boolean(node.hasChildren) });
    }
    return rows;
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
        study_ready=CASE WHEN kind='cloze' THEN ? ELSE ? END,push_ready=?
        WHERE id=? AND revision=? AND kind!='folder' AND deleted_at IS NULL`)
        .run(
          body.content,
          body.answer,
          body.content_objects,
          body.answer_objects,
          new Date().toISOString(),
          studyReady('cloze', content, answer),
          studyReady('topic', content, answer),
          isPushReady(content, answer),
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
        studyReady(node.kind, content, answer),
        isPushReady(content, answer),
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

  private ensureSystemCard(id: string): void {
    if (this.sql.query('SELECT 1 FROM system_cards WHERE node_id=?').get(id)) return;
    const membership = latestZoneMembership(this.sql, 'system_card', id);
    this.sql
      .query(`INSERT OR IGNORE INTO system_cards(node_id,folder_id,position,updated_at)
      SELECT id,?,COALESCE(?,position),? FROM nodes WHERE id=? AND kind='material' AND deleted_at IS NULL`)
      .run(membership?.containerId ?? DEFAULT_SYSTEM_FOLDER_ID, membership?.position ?? null, Date.now(), id);
  }

  resetStudyForKindChange(id: string): void {
    this.ensureSystemCard(id);
    this.sql.query('UPDATE review_cards SET enabled=0,revision=revision+1 WHERE node_id=?').run(id);
    this.sql.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(id);
  }

  setNodeMetadata(id: string, patch: Record<string, unknown>): Material | null {
    const node = this.getNode(id);
    if (!node || node.kind === 'folder') throw Error(t('卡片不存在。'));
    const merged = { ...(node.metadata || {}), ...patch };
    this.sql
      .query('UPDATE nodes SET metadata=?,updated_at=? WHERE id=? AND deleted_at IS NULL')
      .run(JSON.stringify(merged), new Date().toISOString(), id);
    return this.getNode(id);
  }

  create(input: CreateInput, onCreated?: (node: Material) => void): { node: Material; undoable: boolean } {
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

      const plain = content.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[[^\]]*asset:[^\]]*\]/g, ' ');
      const fromText = titleFrom(plain);
      const fallback =
        input.kind === 'material' ? t('未命名提取') : input.kind === 'cloze' ? t('未命名检测卡') : t('未命名主题');
      const title = input.title?.trim() || (fromText === t('未命名') ? fallback : fromText);
      const node = this.insertNew(
        {
          parentId: parent?.id || null,
          sourceId,
          kind: input.kind,
          title,
          content,
          answer,
          anchor,
          folderId: input.kind === 'folder' ? null : parent!.kind === 'folder' ? parent!.id : parent!.folderId,
        },
        input.documents,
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

  private insertNew(input: Omit<NodeInput, 'id' | 'position'>, documents?: CardDocuments): Material {
    const id = nextNodeId();
    const position = Number(this.sql.query('SELECT COALESCE(MAX(position),0)+1 AS next FROM nodes').get()!.next);
    this.insert({ ...input, id, position }, documents);
    if (input.kind !== 'folder') this.sql.setSetting('studySeededV3', false);
    this.sql
      .query('INSERT INTO creation_undo VALUES(?,?,?,?,NULL)')
      .run(
        id,
        input.parentId,
        fingerprint(input.content, input.answer),
        input.anchor ? JSON.stringify(input.anchor) : null,
      );
    return this.getNode(id)!;
  }

  uniqueCardTitle(base: string, excludeId?: string): string {
    const exists = excludeId
      ? this.sql.query("SELECT 1 FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' AND id<>? AND title=? LIMIT 1")
      : this.sql.query("SELECT 1 FROM nodes WHERE deleted_at IS NULL AND kind<>'folder' AND title=? LIMIT 1");
    return nextUniqueTitle(base, candidate =>
      Boolean(excludeId ? exists.get(excludeId, candidate) : exists.get(candidate)),
    );
  }

  rename(id: string, title: string): void {
    const next = title?.trim();
    if (!next) throw Error(t('名称不能为空。'));
    const row = this.sql.query('SELECT kind FROM nodes WHERE id=? AND deleted_at IS NULL').get(id) as
      | { kind: string }
      | undefined;
    if (!row) throw Error(t('项目已删除。'));
    const resolved = row.kind === 'folder' ? next : this.uniqueCardTitle(next, id);
    this.sql
      .query('UPDATE nodes SET title=?,updated_at=? WHERE id=? AND deleted_at IS NULL')
      .run(resolved, new Date().toISOString(), id);
    ftsIndexSync(this.sql, id);
  }

  move(
    id: string,
    parentId: string | null,
    restore?: { expectedParentId: string | null },
    peerId?: string,
    allowCardParent = false,
  ): void {
    this.sql.transaction(() => {
      const node = this.getNode(id),
        target = parentId ? this.getNode(parentId) : null;

      if (!node || (!target && parentId)) throw Error(t('目标位置不存在。'));
      if (restore && node.parentId !== restore.expectedParentId) throw Error(t('卡片位置已变化，无法撤销这次移动。'));
      const peer = peerId ? this.getNode(peerId) : null;
      if (peerId && (!peer || peer.parentId !== parentId || peer.id === id)) throw Error(t('目标位置不存在。'));
      if (target && target.kind !== 'folder' && (node.kind === 'folder' || (!restore && !peer && !allowCardParent)))
        throw Error(t('只能移动到文件夹里。'));
      if (id === parentId || (parentId && this.path(parentId).some(ancestor => ancestor.id === id)))
        throw Error(t('无法移动到自身或自己的下级。'));
      this.sql
        .query('UPDATE nodes SET parent_id=?,updated_at=? WHERE id=?')
        .run(parentId, new Date().toISOString(), id);
      if (node.kind !== 'folder')
        this.updateBranchFolder(id, target?.kind === 'folder' ? target.id : (target?.folderId ?? null));
    });
  }

  placeSiblings(
    parentId: string | null,
    ids: string[],
    peerId: string,
    after: boolean,
  ): Array<{ id: string; before: number; after: number }> {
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

  undoCreation(id: string): { parentId: string | null; removedFromId: string | null; anchor: Anchor | null } {
    return this.sql.transaction(() => {
      const node = this.getNode(id);
      const operation = this.sql.query('SELECT * FROM creation_undo WHERE node_id=? AND undone_at IS NULL').get(id);
      if (!node || !operation) throw Error(t('这张卡片的创建操作已撤销。'));
      if (
        this.sql.query('SELECT 1 FROM review_log WHERE node_id=? AND undone_at IS NULL LIMIT 1').get(id) ||
        this.sql.query('SELECT 1 FROM reading_log WHERE node_id=? AND undone_at IS NULL LIMIT 1').get(id)
      )
        throw Error(t('卡片已有复习记录，请使用删除卡片。'));
      if (fingerprint(node.content, node.answer) !== operation.fingerprint) throw Error(t('请先撤销正文编辑。'));
      if (node.hasChildren) throw Error(t('卡片已有下级，请先处理下级卡片。'));
      const now = new Date().toISOString();
      for (const rel of this.sql
        .query('SELECT parent_id,child_id,kind FROM card_relations WHERE parent_id=? OR child_id=?')
        .all(id, id) as Array<{ parent_id: string; child_id: string; kind: string }>) {
        this.sql
          .query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?')
          .run(rel.parent_id, rel.child_id, rel.kind);
        recordMemoryEvent(this.sql, {
          scope: 'relation',
          a: rel.parent_id,
          b: rel.child_id,
          state: 'off',
          payload: { kind: rel.kind },
        });
      }
      for (const dep of this.sql
        .query(
          'SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE prerequisite_id=? OR dependent_id=?',
        )
        .all(id, id) as Array<{ prerequisite_id: string; dependent_id: string }>) {
        this.sql
          .query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
          .run(dep.prerequisite_id, dep.dependent_id);
        recordMemoryEvent(this.sql, {
          scope: 'prerequisite',
          a: dep.dependent_id,
          b: dep.prerequisite_id,
          state: 'off',
          payload: {},
        });
      }
      this.sql.query('DELETE FROM system_cards WHERE node_id=?').run(id);
      this.sql.query('UPDATE nodes SET deleted_at=? WHERE id=?').run(now, id);
      this.sql.query('UPDATE creation_undo SET undone_at=? WHERE node_id=?').run(now, id);
      this.sql.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(id);
      this.sql.query('UPDATE reading_state SET enabled=0 WHERE node_id=?').run(id);
      return {
        parentId: operation.parent_id === null ? null : String(operation.parent_id),
        removedFromId: node.parentId,
        anchor: operation.anchor ? JSON.parse(String(operation.anchor)) : null,
      };
    });
  }

  search(query: string, kind?: 'cloze' | 'material'): TreeNode[] {
    const parsed = parseCardSearch(query.replaceAll('\0', ''));
    if (kind) parsed.kinds = [kind];
    const keyword = parsed.text.toLowerCase();
    const limit = 40;
    const { clauses, args: filterArgs } = prefixClauses(parsed, 'n');
    if (!keyword && !clauses.length) return [];
    const toNodes = (rows: Array<{ [key: string]: unknown }>) =>
      rows.map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) })) as unknown as TreeNode[];
    const filter = clauses.map(clause => ' AND ' + clause).join('');

    if (!keyword)
      return toNodes(
        this.sql
          .query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
      ORDER BY n.position,n.id LIMIT ?`)
          .all(...filterArgs, limit) as Array<{ [key: string]: unknown }>,
      );
    flushFtsDirty(this.sql);
    const terms = keyword.split(/\s+/u).filter(Boolean);
    const termsJson = JSON.stringify(terms);
    const rows = this.sql
      .query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
        AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE instr(lower(n.title),value)=0)
      ORDER BY (lower(n.title)=?) DESC,(instr(lower(n.title),?)=1) DESC,n.position,n.id LIMIT ?`)
      .all(...filterArgs, termsJson, keyword, keyword, limit) as Array<{ [key: string]: unknown }>;
    if (terms.length && rows.length < limit) {
      const longTerms: string[] = [];
      const shortTerms: string[] = [];
      for (const term of terms) {
        if (Array.from(term).length >= 3) longTerms.push(term);
        else shortTerms.push(term);
      }
      const seenJson = JSON.stringify(rows.map(row => row.id));
      const shortExact = shortTerms.length
        ? `AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE instr(lower(n.title),value)=0 AND instr(lower(n.content),value)=0 AND instr(lower(n.answer),value)=0)`
        : '';
      if (longTerms.length) {
        const expression =
          '{title content answer} : (' +
          longTerms.map(term => '"' + term.replaceAll('"', '""') + '"').join(' AND ') +
          ')';
        const args: Array<string | number | null> = [expression, ...filterArgs];
        if (shortTerms.length) args.push(JSON.stringify(shortTerms));
        args.push(seenJson, limit - rows.length);
        rows.push(
          ...(this.sql
            .query(`SELECT ${treeMetadataColumns} FROM nodes_substrings f JOIN nodes n ON n.rowid=f.rowid
          WHERE nodes_substrings MATCH ? AND n.deleted_at IS NULL AND n.kind<>'folder'${filter}
            ${shortExact}
            AND n.id NOT IN(SELECT value FROM json_each(?)) ORDER BY n.position,n.id LIMIT ?`)
            .all(...args) as Array<{ [key: string]: unknown }>),
        );
      } else {
        rows.push(
          ...(this.sql
            .query(`SELECT ${treeMetadataColumns} FROM nodes n
          WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
            ${shortExact}
            AND n.id NOT IN(SELECT value FROM json_each(?)) ORDER BY n.position,n.id LIMIT ?`)
            .all(...filterArgs, JSON.stringify(shortTerms), seenJson, limit - rows.length) as Array<{
            [key: string]: unknown;
          }>),
        );
      }
    }
    return toNodes(rows);
  }

  folders(): Array<{ id: string; title: string; parentId: string | null }> {
    return this.sql
      .query(
        "SELECT id,title,parent_id AS parentId FROM nodes WHERE kind='folder' AND deleted_at IS NULL ORDER BY position,id",
      )
      .all() as Array<{ id: string; title: string; parentId: string | null }>;
  }

  info(): { count: number; import: unknown; schemaVersion: number } {
    return {
      count: Number(this.sql.query('SELECT count(*) AS n FROM nodes WHERE deleted_at IS NULL').get()!.n),
      import: this.sql.getSetting('importComplete'),
      schemaVersion: Number(this.sql.query('PRAGMA user_version').get()!.user_version),
    };
  }

  hasUnindexedFts(): boolean {
    return Boolean(this.sql.query('SELECT 1 FROM fts_unindexed LIMIT 1').get());
  }

  cardTags(nodeId: string): string[] {
    return this.sql
      .query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag')
      .all(nodeId)
      .map(row => String(row.tag));
  }
}
