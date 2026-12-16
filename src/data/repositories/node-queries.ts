/** 目录树节点只读查询、搜索、导入与默认文件夹维护。 */
import { t } from '../../core/i18n';
import { parseCardSearch, prefixClauses } from '../../core/search-filter';
import { projectStoredDocuments, readDocuments, storeDocuments, type StoredDocuments } from '../../content/document';
import type { Anchor, ChildrenPage, Material, NodeInput, TreeNode } from '../../core/model';
import type { SqlCore } from '../connection';
import { flushFtsDirty, ftsIndexSync } from '../fts-sync';
import { recordMemoryEvent } from '../../sync/op-reducers';
import { syncNodeAssets } from './asset-repo';

// 日记仅匹配指定目录的直属主题，忽略回收站、子目录及其他卡片类型。
export function diaryChildId(sql: SqlCore, parentId: string | null, title: string): string | null {
  const kind = parentId === null ? 'folder' : 'topic';
  const row = sql
    .query(`SELECT id FROM nodes WHERE parent_id IS ? AND kind=? AND title=? AND deleted_at IS NULL
    ORDER BY position,id LIMIT 1`)
    .get(parentId, kind, title);
  return typeof row?.id === 'string' ? row.id : null;
}

export const treeColumns = `n.id, n.parent_id AS parentId, n.folder_id AS folderId,n.priority,n.source_id AS sourceId, n.kind, n.title, n.position`;
export const treeMetadataColumns = `${treeColumns},
 EXISTS(SELECT 1 FROM nodes c WHERE c.parent_id=n.id AND c.deleted_at IS NULL) AS hasChildren`;
export const nodeColumns = `${treeColumns}, n.metadata`;
export const metadataColumns = `${nodeColumns},
 EXISTS(SELECT 1 FROM nodes c WHERE c.parent_id=n.id AND c.deleted_at IS NULL) AS hasChildren`;

export type RawMaterialRow = Omit<
  Material,
  'hasChildren' | 'anchor' | 'metadata' | 'content' | 'answer' | 'documents'
> & {
  hasChildren: number | boolean;
  anchor: string | null;
  metadata: string | null;
  content: string;
  answer: string;
  content_objects: string;
  answer_objects: string;
};

export function material(row: RawMaterialRow | undefined): Material | null {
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

export function ensureDefaultFolderOp(sql: SqlCore, exclude?: string): string {
  const id = exclude === 'folder:unfiled' ? 'folder:recovered' : 'folder:unfiled';
  const stored = sql.getSetting('studySettings') as { defaultFolderName?: string } | null;
  const title =
    id === 'folder:unfiled' ? String(stored?.defaultFolderName || t('默认')).trim() || t('默认') : t('保留的卡片');
  const position = id === 'folder:unfiled' ? -999999 : 0;
  sql
    .query(`INSERT INTO nodes(id,parent_id,source_id,kind,title,position,created_at,updated_at)
      VALUES(?,NULL,NULL,'folder',?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET deleted_at=NULL,parent_id=NULL,position=excluded.position,
        title=CASE WHEN trim(nodes.title)='' OR nodes.title='未归类' THEN excluded.title ELSE nodes.title END`)
    .run(id, title, position, new Date().toISOString(), new Date().toISOString());
  ftsIndexSync(sql, id);
  return id;
}

export function renameDefaultFolderOp(sql: SqlCore, name: string): void {
  const title = String(name || '').trim() || t('默认');
  sql.query("UPDATE nodes SET title=?,updated_at=? WHERE id='folder:unfiled'").run(title, new Date().toISOString());
  ftsIndexSync(sql, 'folder:unfiled');
}

export function importDataOp(
  sql: SqlCore,
  insertNode: (node: NodeInput) => void,
  nodes: NodeInput[],
  origin: string,
): number {
  return sql.transaction(() => {
    if (sql.getSetting('importComplete')) return 0;
    const normalized = nodes.map(node => ({ ...node })),
      byId = new Map(normalized.map(node => [node.id, node]));
    for (const node of normalized) {
      if (node.kind === 'folder') {
        if (node.parentId) {
          const parent = byId.get(node.parentId) || getNodeOp(sql, node.parentId);
          if (parent?.kind !== 'folder') throw Error(t('子文件夹缺少上级文件夹。'));
        }
        node.folderId = null;
        continue;
      }
      if (!node.parentId || (!byId.has(node.parentId) && !getNodeOp(sql, node.parentId)))
        node.parentId = ensureDefaultFolderOp(sql);
    }
    const folders = new Map<string, string>();
    for (const folder of normalized.filter(node => node.kind === 'folder')) {
      const seen = new Set<string>();
      let cursor: NodeInput | Material | undefined | null = folder;
      while (cursor) {
        if (seen.has(cursor.id)) throw Error(t('导入目录包含循环关系。'));
        seen.add(cursor.id);
        cursor = cursor.parentId ? byId.get(cursor.parentId) || getNodeOp(sql, cursor.parentId) : null;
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
        cursor = cursor.parentId ? byId.get(cursor.parentId) || getNodeOp(sql, cursor.parentId) : null;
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
        insertNode(folder);
        insertedFolders.add(folder.id);
      }
    }
    for (const node of normalized) if (node.kind !== 'folder') insertNode(node);
    sql.setSetting('importComplete', { origin, count: nodes.length, at: new Date().toISOString() });
    sql.setSetting('studySeededV3', false);
    return nodes.length;
  });
}

export function childrenOp(
  sql: SqlCore,
  input: { parentId?: string | null; cursor?: { position: number; id: string } | null; limit?: number },
): ChildrenPage {
  const parentId = input.parentId || null;
  const limit = Math.max(1, Math.min(250, input.limit || 150));
  const cursor = input.cursor;
  const predicate = cursor ? 'AND (n.position>? OR (n.position=? AND n.id>?))' : '';
  const args: Array<string | number | null> = [parentId];
  if (cursor) args.push(cursor.position, cursor.position, cursor.id);
  args.push(limit + 1);
  const rows = sql
    .query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.parent_id IS ? AND n.deleted_at IS NULL ${predicate} ORDER BY n.position,n.id LIMIT ?`)
    .all(...args) as Array<Omit<TreeNode, 'hasChildren'> & { hasChildren: number }>;
  const more = rows.length > limit;
  const items: TreeNode[] = rows.slice(0, limit).map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) }));
  const last = items.at(-1);
  return { items, cursor: more && last ? { position: last.position, id: last.id } : null };
}

export function getNodeOp(sql: SqlCore, id: string, includeDeleted = false): Material | null {
  return material(
    sql
      .query(`SELECT ${metadataColumns},n.content,n.answer,n.content_objects,n.answer_objects,n.anchor,n.revision
      FROM nodes n WHERE n.id=?${includeDeleted ? '' : ' AND n.deleted_at IS NULL'}`)
      .get(id) as RawMaterialRow | undefined,
  );
}

export function getNodeForEditorOp(sql: SqlCore, id: string): Material | null {
  const row = sql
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
      sql
        .query('UPDATE nodes SET content=?,answer=?,content_objects=?,answer_objects=? WHERE id=?')
        .run(stored.content, stored.answer, stored.content_objects, stored.answer_objects, id);
      ftsIndexSync(sql, id);
      syncNodeAssets(sql, id, stored);
    }
  }
  return getNodeOp(sql, id);
}

export function pathOp(sql: SqlCore, id: string): TreeNode[] {
  const rows: TreeNode[] = [];
  const seen = new Set<string>();
  const read = (key: string) =>
    sql.query(`SELECT ${treeMetadataColumns} FROM nodes n WHERE n.id=? AND n.deleted_at IS NULL`).get(key) as
      | (Omit<TreeNode, 'hasChildren'> & { hasChildren: number })
      | undefined;
  for (let node = read(id); node; node = node.parentId ? read(node.parentId) : undefined) {
    if (seen.has(node.id)) throw Error(t('目录包含循环关系。'));
    seen.add(node.id);
    rows.unshift({ ...node, hasChildren: Boolean(node.hasChildren) });
  }
  return rows;
}

export function searchNodesOp(sql: SqlCore, query: string, kind?: 'cloze' | 'material'): TreeNode[] {
  const parsed = parseCardSearch(query.replaceAll('\0', ''));
  if (kind) parsed.kinds = [kind];
  const keyword = parsed.text.toLowerCase();
  const limit = 40;
  const { clauses, args: filterArgs } = prefixClauses(parsed, 'n');
  if (!keyword && !clauses.length) return [];
  type TreeNodeRow = Omit<TreeNode, 'hasChildren'> & { hasChildren: number | boolean };
  const toNodes = (rows: TreeNodeRow[]): TreeNode[] =>
    rows.map(row => ({ ...row, hasChildren: Boolean(row.hasChildren) }));
  const filter = clauses.map(clause => ' AND ' + clause).join('');

  if (!keyword)
    return toNodes(
      sql
        .query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
      ORDER BY n.position,n.id LIMIT ?`)
        .all(...filterArgs, limit) as TreeNodeRow[],
    );
  flushFtsDirty(sql);
  const terms = keyword.split(/\s+/u).filter(Boolean);
  const termsJson = JSON.stringify(terms);
  const rows = sql
    .query(`SELECT ${treeMetadataColumns} FROM nodes n
      WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
        AND NOT EXISTS(SELECT 1 FROM json_each(?) WHERE instr(lower(n.title),value)=0)
      ORDER BY (lower(n.title)=?) DESC,(instr(lower(n.title),?)=1) DESC,n.position,n.id LIMIT ?`)
    .all(...filterArgs, termsJson, keyword, keyword, limit) as TreeNodeRow[];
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
        ...(sql
          .query(`SELECT ${treeMetadataColumns} FROM nodes_substrings f JOIN nodes n ON n.rowid=f.rowid
          WHERE nodes_substrings MATCH ? AND n.deleted_at IS NULL AND n.kind<>'folder'${filter}
            ${shortExact}
            AND n.id NOT IN(SELECT value FROM json_each(?)) ORDER BY n.position,n.id LIMIT ?`)
          .all(...args) as TreeNodeRow[]),
      );
    } else {
      rows.push(
        ...(sql
          .query(`SELECT ${treeMetadataColumns} FROM nodes n
          WHERE n.deleted_at IS NULL AND n.kind<>'folder'${filter}
            ${shortExact}
            AND n.id NOT IN(SELECT value FROM json_each(?)) ORDER BY n.position,n.id LIMIT ?`)
          .all(...filterArgs, JSON.stringify(shortTerms), seenJson, limit - rows.length) as TreeNodeRow[]),
      );
    }
  }
  return toNodes(rows);
}

export function listFoldersOp(sql: SqlCore): Array<{ id: string; title: string; parentId: string | null }> {
  return sql
    .query(
      "SELECT id,title,parent_id AS parentId FROM nodes WHERE kind='folder' AND deleted_at IS NULL ORDER BY position,id",
    )
    .all() as Array<{ id: string; title: string; parentId: string | null }>;
}

export function infoOp(sql: SqlCore): { count: number; import: unknown; schemaVersion: number } {
  return {
    count: Number(sql.query('SELECT count(*) AS n FROM nodes WHERE deleted_at IS NULL').get()!.n),
    import: sql.getSetting('importComplete'),
    schemaVersion: Number(sql.query('PRAGMA user_version').get()!.user_version),
  };
}

export function hasUnindexedFtsOp(sql: SqlCore): boolean {
  return Boolean(sql.query('SELECT 1 FROM fts_unindexed LIMIT 1').get());
}

export function cardTagsOp(sql: SqlCore, nodeId: string): string[] {
  return sql
    .query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag')
    .all(nodeId)
    .map(row => String(row.tag));
}

export function undoCreationOp(
  sql: SqlCore,
  id: string,
  fingerprintFn: (content: string, answer: string) => string,
): { parentId: string | null; removedFromId: string | null; anchor: Anchor | null } {
  return sql.transaction(() => {
    const node = getNodeOp(sql, id);
    const operation = sql.query('SELECT * FROM creation_undo WHERE node_id=? AND undone_at IS NULL').get(id);
    if (!node || !operation) throw Error(t('这张卡片的创建操作已撤销。'));
    if (
      sql.query('SELECT 1 FROM review_log WHERE node_id=? AND undone_at IS NULL LIMIT 1').get(id) ||
      sql.query('SELECT 1 FROM reading_log WHERE node_id=? AND undone_at IS NULL LIMIT 1').get(id)
    )
      throw Error(t('卡片已有复习记录，请使用删除卡片。'));
    if (fingerprintFn(node.content, node.answer) !== operation.fingerprint) throw Error(t('请先撤销正文编辑。'));
    if (node.hasChildren) throw Error(t('卡片已有下级，请先处理下级卡片。'));
    const now = new Date().toISOString();
    for (const rel of sql
      .query('SELECT parent_id,child_id,kind FROM card_relations WHERE parent_id=? OR child_id=?')
      .all(id, id) as Array<{ parent_id: string; child_id: string; kind: string }>) {
      sql
        .query('DELETE FROM card_relations WHERE parent_id=? AND child_id=? AND kind=?')
        .run(rel.parent_id, rel.child_id, rel.kind);
      recordMemoryEvent(sql, {
        scope: 'relation',
        a: rel.parent_id,
        b: rel.child_id,
        state: 'off',
        payload: { kind: rel.kind },
      });
    }
    for (const dep of sql
      .query(
        'SELECT prerequisite_id,dependent_id FROM card_dependency_overrides WHERE prerequisite_id=? OR dependent_id=?',
      )
      .all(id, id) as Array<{ prerequisite_id: string; dependent_id: string }>) {
      sql
        .query('DELETE FROM card_dependency_overrides WHERE prerequisite_id=? AND dependent_id=?')
        .run(dep.prerequisite_id, dep.dependent_id);
      recordMemoryEvent(sql, {
        scope: 'prerequisite',
        a: dep.dependent_id,
        b: dep.prerequisite_id,
        state: 'off',
        payload: {},
      });
    }
    sql.query('DELETE FROM system_cards WHERE node_id=?').run(id);
    sql.query('UPDATE nodes SET deleted_at=? WHERE id=?').run(now, id);
    sql.query('UPDATE creation_undo SET undone_at=? WHERE node_id=?').run(now, id);
    sql.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(id);
    sql.query('UPDATE reading_state SET enabled=0 WHERE node_id=?').run(id);
    return {
      parentId: operation.parent_id === null ? null : String(operation.parent_id),
      removedFromId: node.parentId,
      anchor: operation.anchor ? JSON.parse(String(operation.anchor)) : null,
    };
  });
}
