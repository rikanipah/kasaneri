/** 按选中卡片/文件夹导出为独立资料库目录，并在移除导出成功后从源库清理。 */
import { closeSync, copyFileSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SQLOutputValue, StatementSync } from 'node:sqlite';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID, DEFAULT_SYSTEM_FOLDER_ID } from '../../core/model';
import { upgradeV48 } from '../migrations';
import { copySelectedParameters } from './import-parameters';
import { Repository } from '../database';
import { ftsIndexSync } from '../fts-sync';
import { parentFirstFolders } from './folder-order';
import { selectedSystemFolders, bindRelationTarget, transferRelations } from './relation-transfer';
import { embeddedAssets, transferExternal } from './anki-transfer';
import { transferHistory, transferReadingState } from './history-transfer';

type Row = Record<string, SQLOutputValue>;

export interface ExportSelectionScope {
  exportedCardIds: string[];
  removableFolderIds: string[];
}

export interface ExportCardsStageReport extends ExportSelectionScope {
  cards: number;
  folders: number;
  assets: number;
  reviews: number;
}

const findTable = "SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1";
type FindTableReader = { query(sql: typeof findTable): Pick<StatementSync, 'get'> };

export function hasTable(repo: FindTableReader, table: string): boolean {
  return Boolean(repo.query(findTable).get(table));
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' ? v : null;
}

const defaultLabel = `SELECT title FROM (${selectedSystemFolders}) WHERE id=?` as const;
type DefaultLabelReader = { query(sql: typeof defaultLabel): Pick<StatementSync, 'get'> };

/** 只读取此次选卡实际引用的默认体系目录，未自定义时沿用原行为。 */
export function selectedDefaultLabel(source: DefaultLabelReader, selected: string): string | undefined {
  const row = source.query(defaultLabel).get(selected, DEFAULT_SYSTEM_FOLDER_ID);
  if (!row || row.title === '默认文件夹') return;
  if (typeof row.title !== 'string' || !row.title.trim()) throw Error(t('资料库完整性校验失败。'));
  return row.title;
}

/** 仅为本次独占新建的独立导出包初始化默认标签，决不在已有目录或接收库中写入。 */
function initializeNewPackage(directory: string, label: string): Repository {
  const fail = (): never => {
    throw Error(t('资料库完整性校验失败。'));
  };
  mkdirSync(dirname(directory), { recursive: true });
  // 叶目录必须由本次创建；即使已有目录为空也不得复用。
  mkdirSync(directory, { mode: 0o700 });
  const original = lstatSync(directory, { bigint: true });
  const files: Array<{ file: string; fd: number }> = [];
  const check = (empty: boolean) => {
    const current = lstatSync(directory, { bigint: true });
    if (
      !current.isDirectory() ||
      current.ino !== original.ino ||
      current.dev !== original.dev ||
      current.birthtimeNs !== original.birthtimeNs ||
      (empty && readdirSync(directory).length !== files.length)
    )
      fail();
    for (const { file, fd } of files) {
      const opened = fstatSync(fd, { bigint: true }),
        here = lstatSync(file, { bigint: true });
      if (
        !opened.isFile() ||
        !here.isFile() ||
        here.nlink !== 1n ||
        here.ino !== opened.ino ||
        here.dev !== opened.dev ||
        here.birthtimeNs !== opened.birthtimeNs ||
        (empty && opened.size !== 0n)
      )
        fail();
    }
  };
  try {
    check(true);
    for (const name of ['library.sqlite', 'history.sqlite', 'fts.sqlite']) {
      const file = join(directory, name);
      files.push({ file, fd: openSync(file, 'wx+', 0o600) });
    }
    check(true);
    const fresh = new Repository(directory);
    try {
      fresh.transaction(() => {
        check(false);
        // 仅认刚创建的空库及迁移自带的占位行，不改用户已命名的记录。
        const initialized = fresh
          .query(`UPDATE system_folders SET title=?
          WHERE id=? AND title='默认文件夹' AND parent_id IS NULL AND position=-999999
          AND created_at=updated_at AND deleted_at IS NULL
          AND NOT EXISTS(SELECT 1 FROM system_folders WHERE id<>?)
          AND NOT EXISTS(SELECT 1 FROM system_cards)
          AND NOT EXISTS(SELECT 1 FROM nodes WHERE id<>'folder:unfiled')
          AND NOT EXISTS(SELECT 1 FROM memory_events)`)
          .run(label, DEFAULT_SYSTEM_FOLDER_ID, DEFAULT_SYSTEM_FOLDER_ID);
        if (initialized.changes !== 1) fail();
        check(false);
      });
      return fresh;
    } catch (error) {
      fresh.close();
      throw error;
    }
  } finally {
    for (const file of files) closeSync(file.fd);
  }
}

export function collectAssetHashesFromNode(row: Row, out: Set<string>): void {
  for (const field of [row.content, row.answer, row.content_objects, row.answer_objects]) {
    if (typeof field !== 'string' || !field) continue;
    for (const m of field.matchAll(/asset:([a-f0-9]{64})/g)) {
      if (m[1]) out.add(m[1]);
    }
  }
}

const selectBranch = `WITH RECURSIVE
    roots(id,kind,parent_id,folder_id) AS (
      SELECT n.id,n.kind,n.parent_id,n.folder_id FROM json_each(?) r
      CROSS JOIN nodes n ON n.id=r.value WHERE n.deleted_at IS NULL
    ),
    branch(id,kind,parent_id) AS (
      SELECT id,kind,parent_id FROM roots
      UNION
      SELECT n.id,n.kind,n.parent_id FROM branch b JOIN nodes n ON n.parent_id=b.id WHERE n.deleted_at IS NULL
    ),
    ancestors(id,parent_id) AS (
      SELECT p.id,p.parent_id FROM roots r JOIN nodes p
        ON p.id=CASE WHEN r.kind='folder' THEN r.parent_id ELSE r.folder_id END
        WHERE p.kind='folder' AND p.deleted_at IS NULL
      UNION
      SELECT p.id,p.parent_id FROM ancestors a JOIN nodes p ON p.id=a.parent_id
        WHERE p.kind='folder' AND p.deleted_at IS NULL
    )
    SELECT id,kind,parent_id,1 AS member FROM branch
    UNION ALL SELECT id,'folder',parent_id,0 FROM ancestors`;
type SelectBranchReader = { query(sql: typeof selectBranch): Pick<StatementSync, 'iterate'> };

function readSelection(repository: SelectBranchReader, selectedIds: string[]) {
  const uniqueSelected = [...new Set(selectedIds.filter(id => typeof id === 'string' && id.trim()))];
  if (uniqueSelected.length === 0) throw Error(t('请先选择要导出的卡片。'));

  // 只递归节点身份；重叠根由 UNION 去重。补齐的祖先目录不参与子树展开或源库移除。
  const members = repository.query(selectBranch);
  const folderParents = new Map<string, string | null>();
  const exportedCardIds: string[] = [];
  const removableFolderIds: string[] = [];
  for (const row of members.iterate(JSON.stringify(uniqueSelected))) {
    const id = String(row.id);
    if (row.kind === 'folder') folderParents.set(id, row.parent_id ? String(row.parent_id) : null);
    if (!row.member) continue;
    if (row.kind !== 'folder') exportedCardIds.push(id);
    else if (id !== 'folder:unfiled') removableFolderIds.push(id);
  }
  if (!exportedCardIds.length && !removableFolderIds.length) throw Error(t('请先选择要导出的卡片。'));
  return { folderParents, exportedCardIds, removableFolderIds };
}

/** 与实际副本共用同一展开规则，只读将被导出移除的节点，补齐的祖先不计。 */
export function previewExportRemoval(repository: SelectBranchReader, selectedIds: string[]): ExportSelectionScope {
  const { exportedCardIds, removableFolderIds } = readSelection(repository, selectedIds);
  return { exportedCardIds, removableFolderIds };
}

export function sameExportScope(expected: unknown, actual: ExportSelectionScope): boolean {
  if (!expected || typeof expected !== 'object') return false;
  const value = expected as Partial<ExportSelectionScope>;
  const same = (ids: unknown, observed: string[]) => {
    if (!Array.isArray(ids) || ids.length !== observed.length) return false;
    const set = new Set<unknown>(ids);
    return set.size === observed.length && observed.every(id => set.has(id));
  };
  return (
    same(value.exportedCardIds, actual.exportedCardIds) && same(value.removableFolderIds, actual.removableFolderIds)
  );
}

const inExported = 'SELECT value FROM json_each(?)';
const exportNodes = `SELECT n.id,n.parent_id,n.source_id,n.kind,n.title,n.content,n.answer,
      n.content_objects,n.answer_objects,n.anchor,n.position,n.metadata,n.created_at,n.updated_at,
      n.folder_id,n.priority,n.study_ready,n.push_ready
    FROM json_each(?) picked CROSS JOIN nodes n ON n.id=picked.value WHERE n.deleted_at IS NULL`;
const exportAssetLinks = `SELECT node_id, asset_id FROM node_assets WHERE node_id IN (${inExported})` as const;
const exportAssets = `SELECT id, filename, mime, size, relative_path FROM assets WHERE id IN (${inExported})` as const;
const exportTags = `SELECT node_id, tag FROM node_tags WHERE node_id IN (${inExported})` as const;
const exportReviews =
  `SELECT node_id, algorithm, algorithm_version, state, due_at, enabled, revision, updated_at, stage,
                      buried_until, learning_step, day_learning, review_deck_id, reps, lapses, scheduled_days,
                      folder_id, node_alive_cloze, eligible
               FROM review_cards WHERE node_id IN (${inExported})` as const;
const exportDeck =
  'SELECT id, parent_id, title, position, created_at, updated_at FROM review_decks WHERE id=? AND deleted_at IS NULL';

type ExportSource = SelectBranchReader &
  FindTableReader &
  DefaultLabelReader &
  Parameters<typeof copySelectedParameters>[0] & {
    readonly dataDir: string;
    readonly ascendingTodoPriority: boolean;
    readonly db: Parameters<typeof transferRelations>[1] &
      Parameters<typeof transferReadingState>[1] &
      Parameters<typeof transferExternal>[1] &
      Parameters<typeof transferExternal>[2] &
      Parameters<typeof transferHistory>[1];
    query(sql: typeof exportNodes): Pick<StatementSync, 'iterate'>;
    query(sql: typeof exportDeck): Pick<StatementSync, 'get'>;
    query(
      sql: typeof exportAssetLinks | typeof exportAssets | typeof exportTags | typeof exportReviews,
    ): Pick<StatementSync, 'all'>;
  };

/** 将所选卡片/文件夹和目录层级写入独立资料库，保持原包格式。 */
export function exportSelectedCardsToDirectory(
  repository: ExportSource,
  selectedIds: string[],
  targetLibraryDir: string,
  expectedScope?: unknown,
): ExportCardsStageReport {
  const { folderParents, exportedCardIds, removableFolderIds } = readSelection(repository, selectedIds);
  if (expectedScope !== undefined && !sameExportScope(expectedScope, { exportedCardIds, removableFolderIds }))
    throw Error(t('移除导出期间资料已变化或附件不完整，原卡片未删除。请核对源库和目标。'));

  // 目录父级由插入触发器立即检查；卡片的外键在目标事务提交时才检查。
  const exportedIdSet = new Set(parentFirstFolders(folderParents, parent => parent));
  for (const id of exportedCardIds) exportedIdSet.add(id);

  // 按 ID 流式读取正文，避免全量保留卡片正文。
  const nodeRows = repository.query(exportNodes);
  const exportedIdJson = JSON.stringify([...exportedIdSet]);

  const label = selectedDefaultLabel(repository, exportedIdJson);
  const fresh = !existsSync(join(targetLibraryDir, 'library.sqlite'));
  let targetRepo = label ? initializeNewPackage(targetLibraryDir, label) : new Repository(targetLibraryDir);

  let copiedAssets = 0;
  let copiedReviews = 0;
  let copiedFolders = 0;

  try {
    // 空包先切换到来源的新版布局，防止再次打开时把已复制的待办当作旧版重置。
    if (fresh && repository.ascendingTodoPriority && !targetRepo.ascendingTodoPriority) {
      upgradeV48(targetRepo, Date.now());
      targetRepo.close();
      targetRepo = new Repository(targetLibraryDir);
    }
    targetRepo.transaction(() => {
      const insNode = targetRepo.query(
        `INSERT OR REPLACE INTO nodes(
           id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
           anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );

      const assetHashes = new Set<string>();
      const addEmbedded = embeddedAssets(targetRepo, assetHashes);
      let hasDefault = false;
      let copiedNodes = 0;
      for (const n of nodeRows.iterate(exportedIdJson)) {
        copiedNodes++;
        const needsDefault =
          n.id === 'folder:unfiled' ||
          (n.kind !== 'folder' && (!n.folder_id || !exportedIdSet.has(String(n.folder_id))));
        if (needsDefault && !hasDefault) {
          targetRepo.ensureDefaultFolder();
          hasDefault = true;
        }
        collectAssetHashesFromNode(n, assetHashes);
        const id = String(n.id);
        if (id === 'folder:unfiled') {
          if (fresh) targetRepo.renameDefaultFolder(String(n.title));
          continue;
        }
        const isFolder = n.kind === 'folder';
        const rawParent = n.parent_id ? String(n.parent_id) : null;
        const rawFolder = n.folder_id ? String(n.folder_id) : null;
        const folderId = isFolder ? null : rawFolder && exportedIdSet.has(rawFolder) ? rawFolder : 'folder:unfiled';
        const parentId =
          rawParent && exportedIdSet.has(rawParent) ? rawParent : isFolder ? null : (folderId ?? 'folder:unfiled');
        const rawSource = n.source_id ? String(n.source_id) : null;
        const sourceId = rawSource && exportedIdSet.has(rawSource) ? rawSource : null;

        insNode.run(
          id,
          parentId,
          sourceId,
          String(n.kind),
          String(n.title || ''),
          String(n.content || ''),
          String(n.answer || ''),
          strOrNull(n.content_objects),
          strOrNull(n.answer_objects),
          strOrNull(n.anchor),
          Number(n.position || 0),
          typeof n.metadata === 'string' ? n.metadata : '{}',
          String(n.created_at || new Date().toISOString()),
          String(n.updated_at || new Date().toISOString()),
          folderId,
          numOrNull(n.priority),
          Number(n.study_ready ?? 1),
          Number(n.push_ready ?? 1),
        );
        addEmbedded(id, n);
        if (isFolder) {
          copiedFolders += 1;
        } else {
          ftsIndexSync(targetRepo, id, { deferBody: true });
        }
      }

      if (copiedNodes !== exportedIdSet.size) throw Error(t('来源卡片已删除。'));

      // 1. 附件元数据、node_assets 与物理文件

      const nodeAssetRows = hasTable(repository, 'node_assets')
        ? (repository.query(exportAssetLinks).all(exportedIdJson) as Row[])
        : [];
      for (const r of nodeAssetRows) assetHashes.add(String(r.asset_id));

      if (assetHashes.size > 0 && hasTable(repository, 'assets')) {
        const assetJson = JSON.stringify([...assetHashes]);
        const srcAssets = repository.query(exportAssets).all(assetJson) as Row[];
        const insAsset = targetRepo.query(
          'INSERT OR IGNORE INTO assets(id, filename, mime, size, relative_path) VALUES(?,?,?,?,?)',
        );
        const srcAssetsRoot = join(repository.dataDir, 'assets');
        const dstAssetsRoot = join(targetLibraryDir, 'assets');
        for (const a of srcAssets) {
          const rel = String(a.relative_path || '');
          const srcFile = join(srcAssetsRoot, rel);
          const dstFile = join(dstAssetsRoot, rel);
          if (rel && existsSync(srcFile) && !existsSync(dstFile)) {
            mkdirSync(dirname(dstFile), { recursive: true });
            copyFileSync(srcFile, dstFile);
          }
          const res = insAsset.run(
            String(a.id),
            String(a.filename || ''),
            String(a.mime || 'application/octet-stream'),
            Number(a.size || 0),
            rel,
          );
          if (Number(res.changes) > 0) copiedAssets += 1;
        }
      }

      if (nodeAssetRows.length > 0) {
        const insNA = targetRepo.query('INSERT OR IGNORE INTO node_assets(node_id, asset_id) VALUES(?,?)');
        for (const r of nodeAssetRows) insNA.run(String(r.node_id), String(r.asset_id));
      }

      // 2. 标签
      if (hasTable(repository, 'node_tags')) {
        const insTag = targetRepo.query('INSERT OR IGNORE INTO node_tags(node_id, tag) VALUES(?,?)');
        const tagRows = repository.query(exportTags).all(exportedIdJson) as Row[];
        for (const r of tagRows) insTag.run(String(r.node_id), String(r.tag));
      }

      const selection = { selected: exportedIdSet, selectedIds: exportedIdJson };
      transferRelations(bindRelationTarget(targetRepo), repository.db, selection);

      // 4. 复习牌组与复习状态
      const reviewRows = hasTable(repository, 'review_cards')
        ? (repository.query(exportReviews).all(exportedIdJson) as Row[])
        : [];

      const parameterDecks = new Set<string>();
      if (reviewRows.length > 0 && hasTable(repository, 'review_decks')) {
        const deckMap = new Map<string, Row>();
        const getDeckStmt = repository.query(exportDeck);
        const deckQueue: string[] = [];
        for (const r of reviewRows) {
          const did = r.review_deck_id ? String(r.review_deck_id) : null;
          if (did && did !== DEFAULT_REVIEW_DECK_ID && !deckMap.has(did)) deckQueue.push(did);
        }
        while (deckQueue.length > 0) {
          const did = deckQueue.shift()!;
          if (deckMap.has(did) || did === DEFAULT_REVIEW_DECK_ID) continue;
          const d = getDeckStmt.get(did) as Row | undefined;
          if (!d) continue;
          deckMap.set(did, d);
          const pid = d.parent_id ? String(d.parent_id) : null;
          if (pid && pid !== DEFAULT_REVIEW_DECK_ID && !deckMap.has(pid)) deckQueue.push(pid);
        }
        for (const id of deckMap.keys()) parameterDecks.add(id);
        if (
          reviewRows.some(r => r.review_deck_id === DEFAULT_REVIEW_DECK_ID) ||
          [...deckMap.values()].some(d => d.parent_id === DEFAULT_REVIEW_DECK_ID)
        )
          parameterDecks.add(DEFAULT_REVIEW_DECK_ID);
        if (fresh && parameterDecks.has(DEFAULT_REVIEW_DECK_ID)) {
          const row = getDeckStmt.get(DEFAULT_REVIEW_DECK_ID);
          if (row)
            targetRepo.query('UPDATE review_decks SET title=? WHERE id=?').run(row.title, DEFAULT_REVIEW_DECK_ID);
        }
        const deckDepth = (id: string, seen = new Set<string>()): number => {
          if (seen.has(id)) return 0;
          seen.add(id);
          const d = deckMap.get(id);
          const pid = d?.parent_id ? String(d.parent_id) : null;
          return pid && deckMap.has(pid) ? deckDepth(pid, seen) + 1 : 0;
        };
        const orderedDecks = [...deckMap.values()].sort(
          (a, b) =>
            deckDepth(String(a.id)) - deckDepth(String(b.id)) || Number(a.position || 0) - Number(b.position || 0),
        );
        const insDeck = targetRepo.query(
          'INSERT OR IGNORE INTO review_decks(id, parent_id, title, position, created_at, updated_at) VALUES(?,?,?,?,?,?)',
        );
        for (const d of orderedDecks) {
          const pid =
            d.parent_id && (d.parent_id === DEFAULT_REVIEW_DECK_ID || deckMap.has(String(d.parent_id)))
              ? String(d.parent_id)
              : null;
          insDeck.run(
            String(d.id),
            pid,
            String(d.title || t('未命名牌组')),
            Number(d.position || 0),
            String(d.created_at || new Date().toISOString()),
            String(d.updated_at || new Date().toISOString()),
          );
        }

        const insReview = targetRepo.query(
          `INSERT OR REPLACE INTO review_cards(
             node_id, algorithm, algorithm_version, state, due_at, enabled, revision, updated_at, stage,
             buried_until, learning_step, day_learning, review_deck_id, reps, lapses, scheduled_days,
             folder_id, node_alive_cloze, eligible
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        );
        for (const r of reviewRows) {
          const did =
            r.review_deck_id && (r.review_deck_id === DEFAULT_REVIEW_DECK_ID || deckMap.has(String(r.review_deck_id)))
              ? String(r.review_deck_id)
              : DEFAULT_REVIEW_DECK_ID;
          const fid = r.folder_id && exportedIdSet.has(String(r.folder_id)) ? String(r.folder_id) : 'folder:unfiled';
          insReview.run(
            String(r.node_id),
            String(r.algorithm || 'fsrs'),
            String(r.algorithm_version || 'ts-fsrs/6.0.0:FSRS-6'),
            String(r.state || '{}'),
            Number(r.due_at || Date.now()),
            Number(r.enabled ?? 1),
            Number(r.revision ?? 1),
            Number(r.updated_at || Date.now()),
            Number(r.stage ?? 0),
            Number(r.buried_until ?? 0),
            Number(r.learning_step ?? 0),
            Number(r.day_learning ?? 0),
            did,
            Number(r.reps ?? 0),
            Number(r.lapses ?? 0),
            Number(r.scheduled_days ?? 0),
            fid,
            Number(r.node_alive_cloze ?? 1),
            Number(r.eligible ?? 1),
          );
        }
      }

      if (fresh) copySelectedParameters(repository, targetRepo, parameterDecks, folderParents);
      transferReadingState(targetRepo, repository.db, selection);
      transferExternal(targetRepo, repository.db, repository.db, selection, new Map());
      copiedReviews = transferHistory(targetRepo, repository.db, selection);
    });
  } finally {
    targetRepo.close();
  }

  return {
    cards: exportedCardIds.length,
    folders: copiedFolders,
    assets: copiedAssets,
    reviews: copiedReviews,
    exportedCardIds,
    removableFolderIds,
  };
}
