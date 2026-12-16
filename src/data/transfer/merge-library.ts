/** 将外部资料库（解压后的 library 目录）直接合并到当前资料库，并以 `(库名)` 文件夹承载。 */
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { SQLOutputValue } from 'node:sqlite';
import { DatabaseSync } from 'node:sqlite';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import { normalizeReviewOverrides } from '../../core/settings';
import { nextBlankTitle } from '../blank-title';
import type { Repository } from '../database';
import { ftsIndexSync } from '../fts-sync';
import { transferRelations } from './relation-transfer';
import { mergedReviewState } from './review-log-transfer';
import { embeddedAssets, remapSource, sourceAliases, transferExternal } from './anki-transfer';
import { historySource, transferHistory, transferReadingState } from './history-transfer';
import { adoptStudyParameters, validateImportedDecks } from './import-parameters';

type Row = Record<string, SQLOutputValue>;

export interface MergeLibraryReport {
  folderId: string;
  folderTitle: string;
  cards: number;
  folders: number;
  assets: number;
  reviews: number;
}

function hasTable(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(table));
}

function makeFreshId(prefix: string): string {
  return `${prefix}${randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

/** 临时表只属于本次合并的连接。标题冲突按原有次序解决，不把目标库的全部标题留在 JS 堆里。 */
function mergeTitles(
  source: DatabaseSync,
  titles: Iterable<Row>,
  table: 'merge_titles' | 'merge_roots' | 'merge_deck_titles',
) {
  source.exec(`CREATE TEMP TABLE ${table}(title TEXT PRIMARY KEY, suffix INTEGER NOT NULL DEFAULT 2) WITHOUT ROWID`);
  const insert = source.prepare(`INSERT OR IGNORE INTO temp.${table}(title) VALUES(?)`);
  for (const row of titles) insert.run(row.title);
  const lookup = source.prepare(`SELECT suffix FROM temp.${table} WHERE title=?`);
  const advance = source.prepare(`UPDATE temp.${table} SET suffix=? WHERE title=?`);
  return (title: string) => {
    if (insert.run(title).changes) return title;
    // 本次合并只增加标题，已使用的后缀不会重新空出。
    let suffix = Number(lookup.get(title)!.suffix);
    while (!insert.run(`${title}(${suffix})`).changes) suffix++;
    advance.run(suffix + 1, title);
    return `${title}(${suffix})`;
  };
}

/** 节点和牌组分开登记，历史与关系复用同一连接上的临时映射。 */
function mergeIds(src: DatabaseSync, table: 'merge_nodes' | 'merge_decks') {
  src.exec(`CREATE TEMP TABLE ${table}(id TEXT PRIMARY KEY, mapped TEXT NOT NULL) WITHOUT ROWID`);
  const insert = src.prepare(`INSERT INTO temp.${table} VALUES(?,?)`);
  const lookup = src.prepare(`SELECT mapped FROM temp.${table} WHERE id=?`);
  return {
    set(id: string, mapped: string) {
      insert.run(id, mapped);
    },
    get(id: string) {
      return lookup.get(id)?.mapped as string | undefined;
    },
  };
}

/** 仅写入本次新建的牌组和旧版待办文件夹，忽略已删除或未转入的来源。 */
function adoptDeckOverrides(src: DatabaseSync, target: Repository, now: number): void {
  const legacy = !target.ascendingTodoPriority;
  const rows = src.prepare(`
    SELECT d.mapped, s.overrides FROM deck_settings s JOIN temp.merge_decks d ON d.id=s.folder_id
    ${
      legacy
        ? `UNION ALL
      SELECT m.mapped, s.overrides FROM deck_settings s JOIN temp.merge_nodes m ON m.id=s.folder_id
      JOIN nodes n ON n.id=m.id AND n.kind='folder' AND n.deleted_at IS NULL`
        : ''
    }`);
  const write = target.query('INSERT INTO deck_settings(folder_id,overrides,updated_at) VALUES(?,?,?)');
  for (const row of rows.iterate()) {
    const fields = normalizeReviewOverrides(JSON.parse(String(row.overrides)), legacy);
    if (fields && Object.keys(fields).length) write.run(String(row.mapped), JSON.stringify(fields), now);
  }
}

/** 先排目录，再逐行交付卡片。正文不进入目录排序或标识映射。 */
function* mergeNodes(src: DatabaseSync, idMap: ReturnType<typeof mergeIds>): Generator<Row> {
  const columns = `id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
                   anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready`;
  src.exec('CREATE TEMP TABLE merge_folders(seq INTEGER PRIMARY KEY,id TEXT UNIQUE,parent TEXT)');
  const remember = src.prepare('INSERT INTO temp.merge_folders(id,parent) VALUES(?,?)');
  let folderCount = 0;
  let reorder = false;
  const from = 'FROM nodes WHERE deleted_at IS NULL';
  for (const n of src.prepare(`SELECT id,parent_id ${from} AND kind='folder' ORDER BY position,id`).iterate()) {
    const id = String(n.id);
    remember.run(id, n.parent_id || null);
    folderCount++;
    if (id === 'folder:unfiled') continue;
    if (n.parent_id && !idMap.get(String(n.parent_id))) reorder = true;
    idMap.set(id, makeFreshId('mf_'));
  }
  for (const n of src.prepare(`SELECT id ${from} AND kind<>'folder'`).iterate()) {
    if (n.id !== 'folder:unfiled') idMap.set(String(n.id), makeFreshId('mc_'));
  }
  const node = src.prepare(`SELECT ${columns} FROM nodes WHERE id=?`);
  if (reorder) {
    // 与父目录优先的广度遍历一致，读取和追加分开执行，避免遍历过程中修改游标所在的表。
    src.exec(`CREATE INDEX temp.merge_children ON merge_folders(parent,seq);
      CREATE TEMP TABLE merge_order(seq INTEGER PRIMARY KEY,id TEXT UNIQUE);
      INSERT INTO temp.merge_order(id) SELECT f.id FROM temp.merge_folders f
        WHERE NOT EXISTS(SELECT 1 FROM temp.merge_folders p WHERE p.id=f.parent) ORDER BY f.seq`);
    const take = src.prepare('SELECT id FROM temp.merge_order WHERE seq=?');
    const append = src.prepare(
      'INSERT INTO temp.merge_order(id) SELECT id FROM temp.merge_folders WHERE parent=? ORDER BY seq',
    );
    for (let i = 1; i <= folderCount; i++) {
      const entry = take.get(i);
      if (!entry) throw Error(t('目录包含循环关系。'));
      append.run(entry.id);
    }
  }
  const ordered = reorder ? 'merge_order' : 'merge_folders';
  for (const row of src.prepare(`SELECT id FROM temp.${ordered} ORDER BY seq`).iterate()) yield node.get(row.id)!;
  // 排序只携带标识，避免长正文进入排序区。
  for (const row of src.prepare(`SELECT id ${from} AND kind<>'folder' ORDER BY position,id`).iterate())
    yield node.get(row.id)!;
}

/**
 * 将 `sourceLibraryDir` 中的未删除资料合入目标 `repository`：
 * - 在待办区顶层新建 `(<libraryName>)` 文件夹（重名顺延 `(2)(3)`）；
 * - 全部节点重新分配 ID，卡片标题遇重名顺延 `(2)(3)`；
 * - 保留目录层级、附件、标签、关系、复习排程、待办状态与历史复习日志。
 */
export function mergeLibraryIntoRepository(
  repository: Repository,
  sourceLibraryDir: string,
  libraryName: string,
  adoptParameters?: boolean,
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
      if (adoptParameters === true) adoptStudyParameters(src, repository);
      const rootTitles = repository.query(
        "SELECT title FROM nodes WHERE deleted_at IS NULL AND kind='folder' AND parent_id IS NULL",
      );
      const containerTitle = mergeTitles(src, rootTitles.iterate(), 'merge_roots')(baseFolderTitle);
      const containerFolder = repository.create({ kind: 'folder', parentId: null, title: containerTitle }).node;
      report.folderId = containerFolder.id;
      report.folderTitle = containerFolder.title;

      const cardTitles = repository.query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind<>'folder'");
      const allocateCardTitle = mergeTitles(src, cardTitles.iterate(), 'merge_titles');

      // 1. 合并附件元数据与物理文件（按内容 SHA-256 天然去重）
      if (hasTable(src, 'assets')) {
        const srcAssets = src.prepare('SELECT id, filename, mime, size, relative_path FROM assets').iterate();
        const insAsset = repository.query(
          'INSERT OR IGNORE INTO assets(id, filename, mime, size, relative_path) VALUES(?,?,?,?,?)',
        );
        const targetAssetsRoot = join(repository.dataDir, 'assets');
        const sourceAssetsRoot = join(sourceLibraryDir, 'assets');
        for (const a of srcAssets) {
          const rel = String(a.relative_path || '');
          const srcFile = join(sourceAssetsRoot, rel);
          const dstFile = join(targetAssetsRoot, rel);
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
          if (Number(res.changes) > 0) report.assets += 1;
        }
      }

      // 2. 建立新旧 ID 映射，按目录、卡片顺序写入。
      const aliases = sourceAliases(repository, src);
      const addEmbedded = embeddedAssets(repository);
      const idMap = mergeIds(src, 'merge_nodes');
      idMap.set('folder:unfiled', containerFolder.id);

      let basePos = Number(repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM nodes').get()!.p) + 1;
      const insNode = repository.query(
        `INSERT INTO nodes(id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
                           anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );

      for (const n of mergeNodes(src, idMap)) {
        const oldId = String(n.id);
        if (oldId === 'folder:unfiled') continue;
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
          (isFolder ? t('未命名文件夹') : repository.ascendingTodoPriority ? nextBlankTitle(repository) : t('未命名'));
        const finalTitle = isFolder ? rawTitle : allocateCardTitle(rawTitle);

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
          report.folders += 1;
        } else {
          report.cards += 1;
          ftsIndexSync(repository, newId, { deferBody: true });
        }
      }

      // 3. 合并 node_assets
      if (hasTable(src, 'node_assets')) {
        const insNA = repository.query('INSERT OR IGNORE INTO node_assets(node_id, asset_id) VALUES(?,?)');
        for (const row of src.prepare('SELECT node_id, asset_id FROM node_assets').iterate()) {
          const newNodeId = idMap.get(String(row.node_id));
          if (newNodeId && newNodeId !== containerFolder.id) insNA.run(newNodeId, String(row.asset_id));
        }
      }

      // 4. 合并标签
      if (hasTable(src, 'node_tags')) {
        const insTag = repository.query('INSERT OR IGNORE INTO node_tags(node_id, tag) VALUES(?,?)');
        for (const row of src.prepare('SELECT node_id, tag FROM node_tags').iterate()) {
          const newNodeId = idMap.get(String(row.node_id));
          if (newNodeId && newNodeId !== containerFolder.id) insTag.run(newNodeId, String(row.tag));
        }
      }

      const selection = { nodes: idMap, containerId: containerFolder.id };
      transferRelations(repository, src, selection);

      // 6. 合并复习牌组与复习状态
      const deckIdMap = mergeIds(src, 'merge_decks');
      const importOverrides = adoptParameters === true && hasTable(src, 'deck_settings');
      if (hasTable(src, 'review_decks')) {
        const srcDecks = src.prepare(
          'SELECT id, parent_id, title, position, created_at, updated_at FROM review_decks WHERE deleted_at IS NULL',
        );
        if (srcDecks.get()) {
          const prefix = adoptParameters === undefined ? 'rd_' : 'review-deck:';
          const rootDeckId = makeFreshId(prefix);
          const deckTitles = repository.query(
            'SELECT title FROM review_decks WHERE deleted_at IS NULL AND parent_id IS NULL',
          );
          const rootDeckTitle = mergeTitles(src, deckTitles.iterate(), 'merge_deck_titles')(baseFolderTitle);
          let deckPos =
            Number(repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM review_decks').get()!.p) + 1;
          repository
            .query(
              'INSERT INTO review_decks(id, parent_id, title, position, created_at, updated_at) VALUES(?,NULL,?,?,?,?)',
            )
            .run(rootDeckId, rootDeckTitle, deckPos++, nowIso, nowIso);
          // 默认牌组的局部覆盖不能扩散到与它平级的其他牌组。
          const separateDefault =
            importOverrides &&
            !!src.prepare('SELECT 1 FROM deck_settings WHERE folder_id=?').get(DEFAULT_REVIEW_DECK_ID);
          if (!separateDefault) deckIdMap.set(DEFAULT_REVIEW_DECK_ID, rootDeckId);
          for (const d of srcDecks.iterate()) {
            const oldDeckId = String(d.id);
            if (!separateDefault && oldDeckId === DEFAULT_REVIEW_DECK_ID) continue;
            deckIdMap.set(oldDeckId, makeFreshId(prefix));
          }
          const insDeck = repository.query(
            'INSERT INTO review_decks(id, parent_id, title, position, created_at, updated_at) VALUES(?,?,?,?,?,?)',
          );
          for (const d of srcDecks.iterate()) {
            const oldDeckId = String(d.id);
            if (!separateDefault && oldDeckId === DEFAULT_REVIEW_DECK_ID) continue;
            const newDeckId = deckIdMap.get(oldDeckId)!;
            const parentDeck = d.parent_id ? (deckIdMap.get(String(d.parent_id)) ?? rootDeckId) : rootDeckId;
            insDeck.run(
              newDeckId,
              parentDeck,
              String(d.title || t('未命名牌组')),
              deckPos++,
              String(d.created_at || nowIso),
              String(d.updated_at || nowIso),
            );
          }
        }
      }

      if (importOverrides) adoptDeckOverrides(src, repository, nowMs);
      if (adoptParameters) validateImportedDecks(repository.db);

      if (hasTable(src, 'review_cards')) {
        const insReview = repository.query(
          `INSERT OR REPLACE INTO review_cards(node_id, algorithm, algorithm_version, state, due_at, enabled, revision,
                                              updated_at, stage, buried_until, learning_step, day_learning, review_deck_id,
                                              reps, lapses, scheduled_days, folder_id, node_alive_cloze, eligible)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
        );
        for (const r of src
          .prepare(
            `SELECT node_id, algorithm, algorithm_version, state, due_at, enabled, revision, updated_at, stage,
                    buried_until, learning_step, day_learning, review_deck_id, reps, lapses, scheduled_days, folder_id, eligible
             FROM review_cards`,
          )
          .iterate()) {
          const newNodeId = idMap.get(String(r.node_id));
          if (!newNodeId || newNodeId === containerFolder.id) continue;
          const mappedDeck = r.review_deck_id
            ? (deckIdMap.get(String(r.review_deck_id)) ?? DEFAULT_REVIEW_DECK_ID)
            : DEFAULT_REVIEW_DECK_ID;
          const mappedFolder = r.folder_id
            ? (idMap.get(String(r.folder_id)) ?? containerFolder.id)
            : containerFolder.id;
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

      transferReadingState(repository, src, selection);
      transferExternal(repository, src, history, selection, aliases);
      report.reviews = transferHistory(repository, history, { ...selection, decks: deckIdMap, aliases });
    });

    return report;
  } finally {
    src.close();
    srcHist?.close();
  }
}
