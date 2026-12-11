/** 将外部资料库（解压后的 library 目录）直接合并到当前资料库，并以 `(库名)` 文件夹承载。 */
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createTitleAllocator, nextUniqueTitle } from '../../core/card';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import type { Repository } from '../database';
import { ftsIndexSync } from '../fts-sync';

type Row = Record<string, unknown>;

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
): MergeLibraryReport {
  const sourceDbPath = join(sourceLibraryDir, 'library.sqlite');
  if (!existsSync(sourceDbPath)) throw Error(t('快照缺少资料库文件。'));

  const src = new DatabaseSync(sourceDbPath, { readOnly: true });
  const sourceHistPath = join(sourceLibraryDir, 'history.sqlite');
  const srcHist = existsSync(sourceHistPath) ? new DatabaseSync(sourceHistPath, { readOnly: true }) : null;

  try {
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
      const existingTopFolders = new Set(
        (
          repository
            .query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind='folder' AND parent_id IS NULL")
            .all() as Array<{ title: string }>
        ).map(r => r.title),
      );
      const containerTitle = nextUniqueTitle(baseFolderTitle, candidate => existingTopFolders.has(candidate));
      const containerFolder = repository.create({ kind: 'folder', parentId: null, title: containerTitle }).node;
      report.folderId = containerFolder.id;
      report.folderTitle = containerFolder.title;

      const allocateCardTitle = createTitleAllocator(
        (
          repository.query("SELECT title FROM nodes WHERE deleted_at IS NULL AND kind<>'folder'").all() as Array<{
            title: string;
          }>
        ).map(r => r.title),
      );

      // 1. 合并附件元数据与物理文件（按内容 SHA-256 天然去重）
      if (hasTable(src, 'assets')) {
        const srcAssets = src.prepare('SELECT id, filename, mime, size, relative_path FROM assets').all() as Row[];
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

      // 2. 读取源库所有未删除节点并建立新旧 ID 映射
      const srcNodes = src
        .prepare(
          `SELECT id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
                  anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready
           FROM nodes WHERE deleted_at IS NULL ORDER BY CASE WHEN kind='folder' THEN 0 ELSE 1 END, position, id`,
        )
        .all() as Row[];

      const idMap = new Map<string, string>();
      idMap.set('folder:unfiled', containerFolder.id);
      for (const n of srcNodes) {
        const oldId = String(n.id);
        if (oldId === 'folder:unfiled') continue;
        idMap.set(oldId, makeFreshId(n.kind === 'folder' ? 'mf_' : 'mc_'));
      }

      let basePos = Number(repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM nodes').get()!.p) + 1;
      const insNode = repository.query(
        `INSERT INTO nodes(id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
                           anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );

      for (const n of srcNodes) {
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
        const rawTitle = String(n.title || '').trim() || (isFolder ? t('未命名文件夹') : t('未命名'));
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
          typeof n.metadata === 'string' ? n.metadata : '{}',
          String(n.created_at || nowIso),
          String(n.updated_at || nowIso),
          newFolderId,
          typeof n.priority === 'number' ? n.priority : null,
          Number(n.study_ready ?? 1),
          Number(n.push_ready ?? 1),
        );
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
        for (const row of src.prepare('SELECT node_id, asset_id FROM node_assets').all() as Row[]) {
          const newNodeId = idMap.get(String(row.node_id));
          if (newNodeId && newNodeId !== containerFolder.id) insNA.run(newNodeId, String(row.asset_id));
        }
      }

      // 4. 合并标签
      if (hasTable(src, 'node_tags')) {
        const insTag = repository.query('INSERT OR IGNORE INTO node_tags(node_id, tag) VALUES(?,?)');
        for (const row of src.prepare('SELECT node_id, tag FROM node_tags').all() as Row[]) {
          const newNodeId = idMap.get(String(row.node_id));
          if (newNodeId && newNodeId !== containerFolder.id) insTag.run(newNodeId, String(row.tag));
        }
      }

      // 5. 合并卡片关系
      if (hasTable(src, 'card_relations')) {
        const insRel = repository.query(
          `INSERT OR IGNORE INTO card_relations(parent_id, child_id, kind, source_id, anchor, related_role)
           VALUES(?,?,?,?,?,?)`,
        );
        for (const row of src
          .prepare('SELECT parent_id, child_id, kind, source_id, anchor, related_role FROM card_relations')
          .all() as Row[]) {
          let p = idMap.get(String(row.parent_id));
          let c = idMap.get(String(row.child_id));
          if (!p || !c || p === containerFolder.id || c === containerFolder.id) continue;
          const kind = String(row.kind);
          let role = typeof row.related_role === 'string' ? row.related_role : null;
          if (kind === 'related' && p > c) {
            [p, c] = [c, p];
            if (role === 'parent') role = 'child';
            else if (role === 'child') role = 'parent';
          }
          const s = row.source_id ? (idMap.get(String(row.source_id)) ?? null) : null;
          insRel.run(p, c, kind, s, typeof row.anchor === 'string' ? row.anchor : null, role);
        }
      }

      // 6. 合并复习牌组与复习状态
      const deckIdMap = new Map<string, string>();
      if (hasTable(src, 'review_decks')) {
        const existingRootDecks = new Set(
          (
            repository
              .query('SELECT title FROM review_decks WHERE deleted_at IS NULL AND parent_id IS NULL')
              .all() as Array<{ title: string }>
          ).map(r => r.title),
        );
        const srcDecks = src
          .prepare(
            'SELECT id, parent_id, title, position, created_at, updated_at FROM review_decks WHERE deleted_at IS NULL',
          )
          .all() as Row[];
        if (srcDecks.length > 0) {
          const rootDeckId = makeFreshId('rd_');
          const rootDeckTitle = nextUniqueTitle(baseFolderTitle, candidate => existingRootDecks.has(candidate));
          let deckPos =
            Number(repository.query('SELECT COALESCE(MAX(position), 0) AS p FROM review_decks').get()!.p) + 1;
          repository
            .query(
              'INSERT INTO review_decks(id, parent_id, title, position, created_at, updated_at) VALUES(?,NULL,?,?,?,?)',
            )
            .run(rootDeckId, rootDeckTitle, deckPos++, nowIso, nowIso);
          deckIdMap.set(DEFAULT_REVIEW_DECK_ID, rootDeckId);
          for (const d of srcDecks) {
            const oldDeckId = String(d.id);
            if (oldDeckId === DEFAULT_REVIEW_DECK_ID) continue;
            deckIdMap.set(oldDeckId, makeFreshId('rd_'));
          }
          const insDeck = repository.query(
            'INSERT INTO review_decks(id, parent_id, title, position, created_at, updated_at) VALUES(?,?,?,?,?,?)',
          );
          for (const d of srcDecks) {
            const oldDeckId = String(d.id);
            if (oldDeckId === DEFAULT_REVIEW_DECK_ID) continue;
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
          .all() as Row[]) {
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
            String(r.state || '{}'),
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

      // 7. 合并待办阅读状态
      if (hasTable(src, 'reading_state')) {
        const insRead = repository.query(
          `INSERT OR REPLACE INTO reading_state(node_id, due_at, interval_ms, reps, enabled, revision, reading_position,
                                               postponed_at, buried_until, folder_id, eligible)
           VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        );
        for (const r of src
          .prepare(
            `SELECT node_id, due_at, interval_ms, reps, enabled, revision, reading_position, postponed_at, buried_until, folder_id, eligible
             FROM reading_state`,
          )
          .all() as Row[]) {
          const newNodeId = idMap.get(String(r.node_id));
          if (!newNodeId || newNodeId === containerFolder.id) continue;
          const mappedFolder = r.folder_id
            ? (idMap.get(String(r.folder_id)) ?? containerFolder.id)
            : containerFolder.id;
          insRead.run(
            newNodeId,
            Number(r.due_at || nowMs),
            Number(r.interval_ms || 86400000),
            Number(r.reps ?? 0),
            Number(r.enabled ?? 1),
            Number(r.revision ?? 1),
            Number(r.reading_position ?? 0),
            Number(r.postponed_at ?? 0),
            Number(r.buried_until ?? 0),
            mappedFolder,
            Number(r.eligible ?? 1),
          );
        }
      }

      // 8. 合并复习历史日志（优先读源 history.sqlite，兼容旧版内嵌 review_log）
      const logSource = srcHist && hasTable(srcHist, 'review_log') ? srcHist : hasTable(src, 'review_log') ? src : null;
      if (logSource) {
        const insLog = repository.query(
          `INSERT OR IGNORE INTO hist.review_log(event_id, node_id, reviewed_at, rating, algorithm_version, before_state,
                                                 after_state, details, undone_at, before_stage, last_interval, duration_ms)
           VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        );
        for (const l of logSource
          .prepare(
            `SELECT event_id, node_id, reviewed_at, rating, algorithm_version, before_state, after_state, details,
                    undone_at, before_stage, last_interval, duration_ms
             FROM review_log`,
          )
          .all() as Row[]) {
          const newNodeId = idMap.get(String(l.node_id));
          if (!newNodeId || newNodeId === containerFolder.id) continue;
          const res = insLog.run(
            makeFreshId('ml_'),
            newNodeId,
            Number(l.reviewed_at || nowMs),
            Number(l.rating || 3),
            String(l.algorithm_version || 'ts-fsrs/6.0.0:FSRS-6'),
            String(l.before_state || '{}'),
            String(l.after_state || '{}'),
            String(l.details || '{}'),
            typeof l.undone_at === 'number' ? l.undone_at : null,
            typeof l.before_stage === 'number' ? l.before_stage : null,
            typeof l.last_interval === 'number' ? l.last_interval : null,
            typeof l.duration_ms === 'number' ? l.duration_ms : null,
          );
          if (Number(res.changes) > 0) report.reviews += 1;
        }
      }
    });

    return report;
  } finally {
    src.close();
    srcHist?.close();
  }
}
