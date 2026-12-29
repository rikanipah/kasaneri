/** 将外部库合入当前库，普通导入按批次隔离三区目录和参数。 */
import { bindBatchParameters, nextBatchTitle } from './import-batch';
import { hasTable, makeFreshId, mergeIds, mergeNodes } from './merge-source';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { StatementSync } from 'node:sqlite';
import { DatabaseSync } from 'node:sqlite';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import { normalizeReviewOverrides } from '../../core/settings';
import { nextBlankTitle } from '../blank-title';
import type { Repository } from '../database';
import { ftsIndexSync } from '../fts-sync';
import { uniqueName } from '../repositories';
import { bindRelationTarget, transferRelations } from './relation-transfer';
import { mergeAssetCopier } from './merge-assets';
import { mergedReviewState } from './review-log-transfer';
import { embeddedAssets, remapSource, sourceAliases, transferExternal } from './anki-transfer';
import { historySource, transferHistory, transferReadingState } from './history-transfer';
import { adoptStudyParameters, bindStudyWriter, validateImportedDecks } from './import-parameters';

export interface MergeLibraryReport {
  folderId: string;
  folderTitle: string;
  cards: number;
  folders: number;
  assets: number;
  reviews: number;
}

/** 仅写入本次新建的牌组和旧版待办文件夹，忽略已删除或未转入的来源。 */
const insertOverrides = 'INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)';
type PresetWriter = {
  readonly ascendingTodoPriority: boolean;
  query(sql: typeof insertOverrides): Pick<StatementSync, 'run'>;
};

function overrideQuery(legacy: boolean) {
  return `
    SELECT d.mapped, s.overrides FROM deck_settings s JOIN temp.merge_decks d ON d.id=s.folder_id
    ${
      legacy
        ? `UNION ALL
      SELECT m.mapped, s.overrides FROM deck_settings s JOIN temp.merge_nodes m ON m.id=s.folder_id
      JOIN nodes n ON n.id=m.id AND n.kind='folder' AND n.deleted_at IS NULL`
        : ''
    }` as const;
}
type PresetReader = { prepare(sql: ReturnType<typeof overrideQuery>): Pick<StatementSync, 'iterate'> };

export function adoptDeckOverrides(src: PresetReader, target: PresetWriter, now: number): void {
  const legacy = !target.ascendingTodoPriority;
  const rows = src.prepare(overrideQuery(legacy));
  const write = target.query(insertOverrides);
  for (const row of rows.iterate()) {
    const fields = normalizeReviewOverrides(JSON.parse(String(row.overrides)), legacy);
    if (fields && Object.keys(fields).length) write.run(String(row.mapped), JSON.stringify(fields), now);
  }
}

// 每次合库只绑定一次。业务层只接收固定语句和专用操作，不传递目标库连接。
function bindMergeTarget(repository: Repository) {
  return {
    transaction: repository.transaction.bind(repository),
    assetCopier: (source: string) =>
      mergeAssetCopier(source, repository.dataDir, {
        onRollback: repository.onRollback.bind(repository),
        existingPath: (id: string) => repository.getAsset(id)?.relativePath,
        registeredPaths: () => repository.query('SELECT relative_path FROM assets').iterate(),
      }),
    get ascendingTodoPriority() {
      return repository.ascendingTodoPriority;
    },
    nodes: {
      batchTitle: () => nextBatchTitle(repository),
      batchParameters: bindBatchParameters(repository),
      createContainer: (title: string, batch: boolean) =>
        repository.create({ kind: 'folder', parentId: batch ? repository.ensureDefaultFolder() : null, title }).node,
      blankTitle: () => nextBlankTitle(repository),
      index: (nodeId: string) => ftsIndexSync(repository, nodeId, { deferBody: true }),
      rootTitles: (): Pick<StatementSync, 'iterate'> =>
        repository.query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind='folder' AND parent_id IS NULL"),
      folderTitles: (parentId: string | null): Array<{ title: unknown }> =>
        repository
          .query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind='folder' AND parent_id IS ?")
          .all(parentId) as Array<{ title: unknown }>,
      addAsset: (): Pick<StatementSync, 'run'> =>
        repository.query('INSERT OR IGNORE INTO assets(id, filename, mime, size, relative_path) VALUES(?,?,?,?,?)'),
      lastPosition: (): Pick<StatementSync, 'get'> =>
        repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM nodes'),
      addNode: (): Pick<StatementSync, 'run'> =>
        repository.query(`INSERT INTO nodes(id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
                           anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`),
      linkAsset: (): Pick<StatementSync, 'run'> =>
        repository.query('INSERT OR IGNORE INTO node_assets(node_id, asset_id) VALUES(?,?)'),
      addTag: (): Pick<StatementSync, 'run'> =>
        repository.query('INSERT OR IGNORE INTO node_tags(node_id, tag) VALUES(?,?)'),
    },
    decks: {
      adoptStudy: (src: Parameters<typeof adoptStudyParameters>[0]) =>
        adoptStudyParameters(src, bindStudyWriter(repository)),
      adoptOverrides: (src: PresetReader, now: number) => adoptDeckOverrides(src, repository, now),
      validate: () => validateImportedDecks(repository.db),
      deckTitles: (parentId: string | null): Array<{ title: unknown }> =>
        repository
          .query('SELECT title FROM review_decks WHERE deleted_at IS NULL AND parent_id IS ?')
          .all(parentId) as Array<{ title: unknown }>,
      lastDeckPosition: (): Pick<StatementSync, 'get'> =>
        repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM review_decks'),
      addRootDeck: (): Pick<StatementSync, 'run'> =>
        repository.query(
          'INSERT INTO review_decks(id, parent_id, title, position, created_at, updated_at) VALUES(?,NULL,?,?,?,?)',
        ),
      addDeck: (): Pick<StatementSync, 'run'> =>
        repository.query(
          'INSERT INTO review_decks(id, parent_id, title, position, created_at, updated_at) VALUES(?,?,?,?,?,?)',
        ),
      addReview: (): Pick<StatementSync, 'run'> =>
        repository.query(`INSERT OR REPLACE INTO review_cards(node_id, algorithm, algorithm_version, state, due_at, enabled, revision,
                                              updated_at, stage, buried_until, learning_step, day_learning, review_deck_id,
                                              reps, lapses, scheduled_days, folder_id, node_alive_cloze, eligible)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`),
    },
    transfer: {
      aliases: sourceAliases.bind(null, repository),
      embedded: embeddedAssets.bind(null, repository),
      relations: transferRelations.bind(null, bindRelationTarget(repository)),
      reading: transferReadingState.bind(null, repository),
      external: transferExternal.bind(null, repository),
      history: transferHistory.bind(null, repository),
    },
  };
}

type MergeTarget = ReturnType<typeof bindMergeTarget>;

export function mergeIntoLibrary(
  repository: Repository,
  sourceLibraryDir: string,
  libraryName: string,
  adoptParameters?: boolean,
  batch = false,
): MergeLibraryReport {
  return mergeLibraryIntoRepository(bindMergeTarget(repository), sourceLibraryDir, libraryName, adoptParameters, batch);
}

/**
 * 将 `sourceLibraryDir` 中的未删除资料合入目标 `repository`：
 * - 在待办区顶层新建 `(<libraryName>)` 文件夹（重名顺延 `(2)(3)`）；
 * - 全部节点重新分配 ID，卡片标题遇重名顺延 `(2)(3)`；
 * - 保留目录层级、附件、标签、关系、复习排程、待办状态与历史复习日志。
 */
export function mergeLibraryIntoRepository(
  repository: MergeTarget,
  sourceLibraryDir: string,
  libraryName: string,
  adoptParameters?: boolean,
  batch = false,
): MergeLibraryReport {
  const sourceDbPath = join(sourceLibraryDir, 'library.sqlite');
  if (!existsSync(sourceDbPath)) throw Error(t('快照缺少资料库文件。'));

  const src = new DatabaseSync(sourceDbPath, { readOnly: true });
  const sourceHistPath = join(sourceLibraryDir, 'history.sqlite');
  let srcHist: DatabaseSync | null = null;
  try {
    if (existsSync(sourceHistPath)) srcHist = new DatabaseSync(sourceHistPath, { readOnly: true });
    // 两次遍历必须读取同一快照。只读源库的临时表与排序允许使用磁盘。
    src.exec('PRAGMA temp_store=FILE; BEGIN');
    srcHist?.exec('BEGIN');
    const history = historySource(src, srcHist);
    return mergeSnapshot(repository, src, history, sourceLibraryDir, libraryName, adoptParameters, batch);
  } finally {
    src.close();
    srcHist?.close();
  }
}

const assetsSql =
  'SELECT id,filename,mime,size,CASE WHEN instr(relative_path,char(0))=0 THEN relative_path END AS relative_path FROM assets';
const linksSql = 'SELECT node_id, asset_id FROM node_assets';
const tagsSql = 'SELECT node_id, tag FROM node_tags';
const decksSql =
  'SELECT id, parent_id, title, position, created_at, updated_at FROM review_decks WHERE deleted_at IS NULL';
const defaultPresetSql = 'SELECT 1 FROM deck_settings WHERE folder_id=?';
const reviewsSql = `SELECT node_id, algorithm, algorithm_version, state, due_at, enabled, revision, updated_at, stage,
                    buried_until, learning_step, day_learning, review_deck_id, reps, lapses, scheduled_days, folder_id, eligible
             FROM review_cards`;

// 源库与历史库可共用连接。只有主库端允许维护映射和目录顺序临时表。
type MergeSource = Parameters<typeof hasTable>[0] &
  Parameters<typeof mergeIds>[0] &
  Parameters<typeof mergeNodes>[0] &
  Parameters<typeof adoptStudyParameters>[0] &
  PresetReader &
  Parameters<typeof sourceAliases>[1] &
  Parameters<typeof transferRelations>[1] &
  Parameters<typeof transferReadingState>[1] &
  Parameters<typeof transferExternal>[1] & {
    prepare(
      sql: typeof assetsSql | typeof linksSql | typeof tagsSql | typeof reviewsSql,
    ): Pick<StatementSync, 'iterate'>;
    prepare(sql: typeof decksSql): Pick<StatementSync, 'get' | 'iterate'>;
    prepare(sql: typeof defaultPresetSql): Pick<StatementSync, 'get'>;
  };
type MergeHistory = Parameters<typeof transferExternal>[2] & Parameters<typeof transferHistory>[1];

export function mergeSnapshot(
  repository: MergeTarget,
  src: MergeSource,
  history: MergeHistory,
  sourceLibraryDir: string,
  libraryName: string,
  adoptParameters?: boolean,
  batch = false,
): MergeLibraryReport {
  const cleanName = libraryName.trim() || t('导入资料库');
  const baseFolderTitle = `(${cleanName})`;
  const nowIso = new Date().toISOString();
  const nowMs = Date.now();

  const report: MergeLibraryReport = {
    folderId: '',
    folderTitle: '',
    cards: 0,
    folders: 0,
    assets: 0,
    reviews: 0,
  };

  repository.transaction(() => {
    if (!batch && adoptParameters === true) repository.decks.adoptStudy(src);
    const containerTitle = batch ? repository.nodes.batchTitle() : baseFolderTitle;
    const containerFolder = repository.nodes.createContainer(containerTitle, batch);
    const parameters = batch ? repository.nodes.batchParameters(src, !!adoptParameters, containerFolder.id) : undefined;
    report.folderId = containerFolder.id;
    report.folderTitle = containerFolder.title;

    const usedFolderTitles = new Map<string | null, string[]>();
    const allocateFolderTitle = (parentId: string | null, desired: string) => {
      let used = usedFolderTitles.get(parentId);
      if (!used) {
        used = repository.nodes.folderTitles(parentId).map(row => String(row.title));
        usedFolderTitles.set(parentId, used);
      }
      const title = uniqueName(desired, used);
      used.push(title);
      return title;
    };

    // 1. 合并附件元数据与物理文件（按内容 SHA-256 天然去重）
    if (hasTable(src, 'assets')) {
      const srcAssets = src.prepare(assetsSql).iterate();
      const insAsset = repository.nodes.addAsset();
      const copy = repository.assetCopier(sourceLibraryDir);
      for (const a of srcAssets) {
        const rel = String(a.relative_path || '');
        const res = insAsset.run(
          String(a.id),
          String(a.filename || ''),
          String(a.mime || 'application/octet-stream'),
          Number(a.size || 0),
          rel,
        );
        const added = Number(res.changes) > 0;
        copy(rel, added ? undefined : String(a.id));
        if (added) report.assets += 1;
      }
    }

    // 2. 建立新旧 ID 映射，按目录、卡片顺序写入。
    const aliases = repository.transfer.aliases(src);
    const addEmbedded = repository.transfer.embedded();
    const idMap = mergeIds(src, 'merge_nodes');
    idMap.set('folder:unfiled', batch ? makeFreshId('mf_') : containerFolder.id);

    let basePos = Number(repository.nodes.lastPosition().get()!.p) + 1;
    const insNode = repository.nodes.addNode();

    for (const n of mergeNodes(src, idMap)) {
      const oldId = String(n.id);
      if (!batch && oldId === 'folder:unfiled') continue;
      const newId = idMap.get(oldId)!;
      const isFolder = n.kind === 'folder';
      const rawParent = n.parent_id ? String(n.parent_id) : null;
      const newParentId = rawParent ? (idMap.get(rawParent) ?? containerFolder.id) : containerFolder.id;
      const rawSource = n.source_id ? String(n.source_id) : null;
      const newSourceId = rawSource ? (idMap.get(rawSource) ?? null) : null;
      const rawFolder = n.folder_id ? String(n.folder_id) : null;
      const newFolderId = isFolder
        ? null
        : rawFolder
          ? (idMap.get(rawFolder) ?? containerFolder.id)
          : containerFolder.id;
      const rawTitle =
        String(n.title || '').trim() ||
        (isFolder ? t('未命名文件夹') : repository.ascendingTodoPriority ? repository.nodes.blankTitle() : t('未命名'));
      const finalTitle = isFolder ? allocateFolderTitle(newParentId, rawTitle) : rawTitle;

      insNode.run(
        newId,
        newParentId,
        newSourceId,
        String(n.kind),
        finalTitle,
        String(n.content || ''),
        String(n.answer || ''),
        typeof n.content_objects === 'string' ? n.content_objects : null,
        typeof n.answer_objects === 'string' ? n.answer_objects : null,
        typeof n.anchor === 'string' ? n.anchor : null,
        basePos++,
        typeof n.metadata === 'string' ? remapSource(n.metadata, aliases, 'node') : '{}',
        String(n.created_at || nowIso),
        String(n.updated_at || nowIso),
        newFolderId,
        typeof n.priority === 'number' ? n.priority : null,
        Number(n.study_ready ?? 1),
        Number(n.push_ready ?? 1),
      );
      addEmbedded(newId, n);
      if (isFolder) {
        parameters?.folder(oldId, newId, newParentId === containerFolder.id);
        report.folders += 1;
      } else {
        report.cards += 1;
        repository.nodes.index(newId);
      }
    }

    // 3. 合并 node_assets
    if (hasTable(src, 'node_assets')) {
      const insNA = repository.nodes.linkAsset();
      for (const row of src.prepare(linksSql).iterate()) {
        const newNodeId = idMap.get(String(row.node_id));
        if (newNodeId && newNodeId !== containerFolder.id) insNA.run(newNodeId, String(row.asset_id));
      }
    }

    // 4. 合并标签
    if (hasTable(src, 'node_tags')) {
      const insTag = repository.nodes.addTag();
      for (const row of src.prepare(tagsSql).iterate()) {
        const newNodeId = idMap.get(String(row.node_id));
        if (newNodeId && newNodeId !== containerFolder.id) insTag.run(newNodeId, String(row.tag));
      }
    }

    const selection = { nodes: idMap, containerId: containerFolder.id, batchTitle: batch ? containerTitle : undefined };
    repository.transfer.relations(src, selection);

    // 6. 合并复习牌组与复习状态
    const deckIdMap = mergeIds(src, 'merge_decks');
    const roots: string[] = [];
    const importOverrides = adoptParameters === true && hasTable(src, 'deck_settings');
    if (hasTable(src, 'review_decks')) {
      const srcDecks = src.prepare(decksSql);
      if (srcDecks.get()) {
        const prefix = adoptParameters === undefined ? 'rd_' : 'review-deck:';
        const rootDeckId = makeFreshId(batch ? 'review-deck:import-' : prefix);
        const usedDeckTitles = new Map<string | null, string[]>();
        const allocateDeckTitle = (parentId: string | null, desired: string) => {
          let used = usedDeckTitles.get(parentId);
          if (!used) {
            used = repository.decks.deckTitles(parentId).map(row => String(row.title));
            usedDeckTitles.set(parentId, used);
          }
          const title = uniqueName(desired, used);
          used.push(title);
          return title;
        };
        const rootDeckTitle = batch
          ? allocateDeckTitle(DEFAULT_REVIEW_DECK_ID, containerTitle)
          : allocateDeckTitle(null, baseFolderTitle);
        let deckPos = Number(repository.decks.lastDeckPosition().get()!.p) + 1;
        if (batch)
          repository.decks.addDeck().run(rootDeckId, DEFAULT_REVIEW_DECK_ID, rootDeckTitle, deckPos++, nowIso, nowIso);
        else repository.decks.addRootDeck().run(rootDeckId, rootDeckTitle, deckPos++, nowIso, nowIso);
        // 默认牌组的局部覆盖不能扩散到与它平级的其他牌组。
        const separateDefault =
          batch || (importOverrides && !!src.prepare(defaultPresetSql).get(DEFAULT_REVIEW_DECK_ID));
        if (!separateDefault) deckIdMap.set(DEFAULT_REVIEW_DECK_ID, rootDeckId);
        for (const d of srcDecks.iterate()) {
          const oldDeckId = String(d.id);
          if (!separateDefault && oldDeckId === DEFAULT_REVIEW_DECK_ID) continue;
          deckIdMap.set(oldDeckId, makeFreshId(prefix));
        }
        const insDeck = repository.decks.addDeck();
        for (const d of srcDecks.iterate()) {
          const oldDeckId = String(d.id);
          if (!separateDefault && oldDeckId === DEFAULT_REVIEW_DECK_ID) continue;
          const newDeckId = deckIdMap.get(oldDeckId)!;
          const parentDeck = d.parent_id ? (deckIdMap.get(String(d.parent_id)) ?? rootDeckId) : rootDeckId;
          if (batch && parentDeck === rootDeckId) roots.push(newDeckId);
          insDeck.run(
            newDeckId,
            parentDeck,
            allocateDeckTitle(parentDeck, String(d.title || t('未命名牌组'))),
            deckPos++,
            String(d.created_at || nowIso),
            String(d.updated_at || nowIso),
          );
        }
      }
    }

    if (importOverrides) repository.decks.adoptOverrides(src, nowMs);
    for (const id of roots) parameters?.deck(id);
    parameters?.finish();
    if (adoptParameters) repository.decks.validate();

    if (hasTable(src, 'review_cards')) {
      const insReview = repository.decks.addReview();
      for (const r of src.prepare(reviewsSql).iterate()) {
        const newNodeId = idMap.get(String(r.node_id));
        if (!newNodeId || newNodeId === containerFolder.id) continue;
        const mappedDeck = r.review_deck_id
          ? (deckIdMap.get(String(r.review_deck_id)) ?? DEFAULT_REVIEW_DECK_ID)
          : DEFAULT_REVIEW_DECK_ID;
        const mappedFolder = r.folder_id ? (idMap.get(String(r.folder_id)) ?? containerFolder.id) : containerFolder.id;
        insReview.run(
          newNodeId,
          String(r.algorithm || 'fsrs'),
          String(r.algorithm_version || 'ts-fsrs/6.0.0:FSRS-6'),
          mergedReviewState(String(r.state || '{}'), String(r.algorithm_version), String(r.node_id), newNodeId),
          Number(r.due_at || nowMs),
          Number(r.enabled ?? 1),
          Number(r.revision ?? 1),
          Number(r.updated_at || nowMs),
          Number(r.stage ?? 0),
          Number(r.buried_until ?? 0),
          Number(r.learning_step ?? 0),
          Number(r.day_learning ?? 0),
          mappedDeck,
          Number(r.reps ?? 0),
          Number(r.lapses ?? 0),
          Number(r.scheduled_days ?? 0),
          mappedFolder,
          Number(r.eligible ?? 1),
        );
      }
    }

    repository.transfer.reading(src, selection);
    repository.transfer.external(src, history, selection, aliases);
    report.reviews = repository.transfer.history(history, { ...selection, decks: deckIdMap, aliases });
  });

  return report;
}
