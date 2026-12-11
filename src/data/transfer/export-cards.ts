/** 按选中卡片/文件夹导出为独立资料库目录，并在移除导出成功后从源库清理。 */
import { copyFileSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { t } from '../../core/i18n';
import { DEFAULT_REVIEW_DECK_ID } from '../../core/model';
import { Repository } from '../database';
import { ftsIndexDelete, ftsIndexSync } from '../fts-sync';

type Row = Record<string, unknown>;
type SqlVal = string | number | null;

export interface ExportCardsStageReport {
  cards: number;
  folders: number;
  assets: number;
  reviews: number;
  exportedCardIds: string[];
  removableFolderIds: string[];
}

function hasTable(repo: Repository, table: string): boolean {
  return Boolean(repo.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1").get(table));
}

function strOrNull(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' ? v : null;
}

function collectAssetHashesFromNode(row: Row, out: Set<string>): void {
  for (const field of [row.content, row.answer, row.content_objects, row.answer_objects]) {
    if (typeof field !== 'string' || !field) continue;
    for (const m of field.matchAll(/asset:([a-f0-9]{64})/g)) {
      if (m[1]) out.add(m[1]);
    }
  }
}

/**
 * 将源库中选中的卡片/文件夹（含完整数据与目录层级）写入目标资料库目录 `targetLibraryDir`。
 * 目标目录本身是完整的 schema 46 资料库，可直接打包为 `.kasaneri` 或合并到其他资料库。
 */
export function exportSelectedCardsToDirectory(
  repository: Repository,
  selectedIds: string[],
  targetLibraryDir: string,
): ExportCardsStageReport {
  const uniqueSelected = [...new Set(selectedIds.filter(id => typeof id === 'string' && id.trim()))];
  if (uniqueSelected.length === 0) throw Error(t('请先选择要导出的卡片。'));

  const nodeMap = new Map<string, Row>();
  const getNodeStmt = repository.query(
    `SELECT id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
            anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready
     FROM nodes WHERE id=? AND deleted_at IS NULL`,
  );
  const getChildrenStmt = repository.query(
    `SELECT id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
            anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready
     FROM nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY position, id`,
  );

  const removableFolderIds = new Set<string>();
  const queue: string[] = [];

  for (const id of uniqueSelected) {
    const row = getNodeStmt.get(id) as Row | undefined;
    if (!row) continue;
    nodeMap.set(id, row);
    if (row.kind === 'folder') {
      if (id !== 'folder:unfiled') removableFolderIds.add(id);
      queue.push(id);
    }
  }

  // 递归展开所有被显式选中的文件夹
  while (queue.length > 0) {
    const parentId = queue.shift()!;
    const children = getChildrenStmt.all(parentId) as Row[];
    for (const child of children) {
      const cid = String(child.id);
      if (!nodeMap.has(cid)) nodeMap.set(cid, child);
      if (child.kind === 'folder') {
        if (cid !== 'folder:unfiled') removableFolderIds.add(cid);
        queue.push(cid);
      }
    }
  }

  const exportedCardIds = [...nodeMap.values()].filter(n => n.kind !== 'folder').map(n => String(n.id));

  if (exportedCardIds.length === 0 && removableFolderIds.size === 0) {
    throw Error(t('请先选择要导出的卡片。'));
  }

  // 补齐所有导出节点的祖先文件夹，保持原目录层级结构
  const ancestorQueue = [...nodeMap.values()];
  while (ancestorQueue.length > 0) {
    const cur = ancestorQueue.shift()!;
    const pid = cur.parent_id ? String(cur.parent_id) : null;
    const fid = cur.folder_id ? String(cur.folder_id) : null;
    for (const refId of [pid, fid]) {
      if (!refId || nodeMap.has(refId)) continue;
      const refRow = getNodeStmt.get(refId) as Row | undefined;
      if (refRow && refRow.kind === 'folder') {
        nodeMap.set(refId, refRow);
        ancestorQueue.push(refRow);
      }
    }
  }

  // 按深度排序（先祖先文件夹，后子节点），确保插入顺序满足父子关系
  const depthCache = new Map<string, number>();
  const getDepth = (id: string, visiting = new Set<string>()): number => {
    const cached = depthCache.get(id);
    if (cached !== undefined) return cached;
    if (visiting.has(id)) return 0;
    visiting.add(id);
    const row = nodeMap.get(id);
    const pid = row?.parent_id ? String(row.parent_id) : null;
    const d = pid && nodeMap.has(pid) ? getDepth(pid, visiting) + 1 : 0;
    depthCache.set(id, d);
    return d;
  };

  const orderedNodes = [...nodeMap.values()].sort((a, b) => {
    const af = a.kind === 'folder' ? 0 : 1;
    const bf = b.kind === 'folder' ? 0 : 1;
    if (af !== bf) return af - bf;
    const da = getDepth(String(a.id));
    const db = getDepth(String(b.id));
    if (da !== db) return da - db;
    return Number(a.position || 0) - Number(b.position || 0);
  });

  const exportedIdSet = new Set(nodeMap.keys());
  const exportedIdJson = JSON.stringify([...exportedIdSet]);
  const inExported = 'SELECT value FROM json_each(?)';

  mkdirSync(targetLibraryDir, { recursive: true });
  const targetRepo = new Repository(targetLibraryDir);

  let copiedAssets = 0;
  let copiedReviews = 0;
  let copiedFolders = 0;

  try {
    targetRepo.transaction(() => {
      const insNode = targetRepo.query(
        `INSERT OR REPLACE INTO nodes(
           id, parent_id, source_id, kind, title, content, answer, content_objects, answer_objects,
           anchor, position, metadata, created_at, updated_at, folder_id, priority, study_ready, push_ready
         ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      );

      for (const n of orderedNodes) {
        const id = String(n.id);
        if (id === 'folder:unfiled') continue;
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
        if (isFolder) {
          copiedFolders += 1;
        } else {
          ftsIndexSync(targetRepo, id, { deferBody: true });
        }
      }

      // 1. 附件元数据、node_assets 与物理文件
      const assetHashes = new Set<string>();
      for (const n of orderedNodes) collectAssetHashesFromNode(n, assetHashes);

      const nodeAssetRows = hasTable(repository, 'node_assets')
        ? (repository
            .query(`SELECT node_id, asset_id FROM node_assets WHERE node_id IN (${inExported})`)
            .all(exportedIdJson) as Row[])
        : [];
      for (const r of nodeAssetRows) assetHashes.add(String(r.asset_id));

      if (assetHashes.size > 0 && hasTable(repository, 'assets')) {
        const assetJson = JSON.stringify([...assetHashes]);
        const srcAssets = repository
          .query(`SELECT id, filename, mime, size, relative_path FROM assets WHERE id IN (${inExported})`)
          .all(assetJson) as Row[];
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
        const tagRows = repository
          .query(`SELECT node_id, tag FROM node_tags WHERE node_id IN (${inExported})`)
          .all(exportedIdJson) as Row[];
        for (const r of tagRows) insTag.run(String(r.node_id), String(r.tag));
      }

      // 3. 卡片关系（两端均在导出集合内）
      if (hasTable(repository, 'card_relations')) {
        const insRel = targetRepo.query(
          `INSERT OR IGNORE INTO card_relations(parent_id, child_id, kind, source_id, anchor, related_role)
           VALUES(?,?,?,?,?,?)`,
        );
        const relRows = repository
          .query(
            `SELECT parent_id, child_id, kind, source_id, anchor, related_role
             FROM card_relations
             WHERE parent_id IN (${inExported}) AND child_id IN (${inExported})`,
          )
          .all(exportedIdJson, exportedIdJson) as Row[];
        for (const r of relRows) {
          const s = r.source_id && exportedIdSet.has(String(r.source_id)) ? String(r.source_id) : null;
          insRel.run(
            String(r.parent_id),
            String(r.child_id),
            String(r.kind),
            s,
            strOrNull(r.anchor),
            strOrNull(r.related_role),
          );
        }
      }

      // 4. 复习牌组与复习状态
      const reviewRows = hasTable(repository, 'review_cards')
        ? (repository
            .query(
              `SELECT node_id, algorithm, algorithm_version, state, due_at, enabled, revision, updated_at, stage,
                      buried_until, learning_step, day_learning, review_deck_id, reps, lapses, scheduled_days,
                      folder_id, node_alive_cloze, eligible
               FROM review_cards WHERE node_id IN (${inExported})`,
            )
            .all(exportedIdJson) as Row[])
        : [];

      if (reviewRows.length > 0 && hasTable(repository, 'review_decks')) {
        const deckMap = new Map<string, Row>();
        const getDeckStmt = repository.query(
          'SELECT id, parent_id, title, position, created_at, updated_at FROM review_decks WHERE id=? AND deleted_at IS NULL',
        );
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

      // 5. 待办阅读状态
      if (hasTable(repository, 'reading_state')) {
        const readRows = repository
          .query(
            `SELECT node_id, due_at, interval_ms, reps, enabled, revision, reading_position, postponed_at,
                    buried_until, folder_id, eligible
             FROM reading_state WHERE node_id IN (${inExported})`,
          )
          .all(exportedIdJson) as Row[];
        const insRead = targetRepo.query(
          `INSERT OR REPLACE INTO reading_state(
             node_id, due_at, interval_ms, reps, enabled, revision, reading_position, postponed_at,
             buried_until, folder_id, eligible
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?)`,
        );
        for (const r of readRows) {
          const fid = r.folder_id && exportedIdSet.has(String(r.folder_id)) ? String(r.folder_id) : 'folder:unfiled';
          insRead.run(
            String(r.node_id),
            Number(r.due_at || Date.now()),
            Number(r.interval_ms || 86400000),
            Number(r.reps ?? 0),
            Number(r.enabled ?? 1),
            Number(r.revision ?? 1),
            Number(r.reading_position ?? 0),
            Number(r.postponed_at ?? 0),
            Number(r.buried_until ?? 0),
            fid,
            Number(r.eligible ?? 1),
          );
        }
      }

      // 6. 外部映射记录
      if (hasTable(repository, 'external_links')) {
        const linkRows = repository
          .query(`SELECT node_id, system, external_id, details FROM external_links WHERE node_id IN (${inExported})`)
          .all(exportedIdJson) as Row[];
        const insLink = targetRepo.query(
          'INSERT OR IGNORE INTO external_links(node_id, system, external_id, details) VALUES(?,?,?,?)',
        );
        for (const r of linkRows) {
          insLink.run(
            String(r.node_id),
            String(r.system || ''),
            String(r.external_id || ''),
            typeof r.details === 'string' ? r.details : '{}',
          );
        }
      }

      // 7. 复习历史日志（hist.review_log）
      const logRows = repository
        .query(
          `SELECT event_id, node_id, reviewed_at, rating, algorithm_version, before_state, after_state, details,
                  undone_at, before_stage, last_interval, duration_ms
           FROM hist.review_log WHERE node_id IN (${inExported})`,
        )
        .all(exportedIdJson) as Row[];
      if (logRows.length > 0) {
        const insLog = targetRepo.query(
          `INSERT OR IGNORE INTO hist.review_log(
             event_id, node_id, reviewed_at, rating, algorithm_version, before_state, after_state, details,
             undone_at, before_stage, last_interval, duration_ms
           ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
        );
        for (const l of logRows) {
          const res = insLog.run(
            String(l.event_id),
            String(l.node_id),
            Number(l.reviewed_at || Date.now()),
            Number(l.rating || 3),
            String(l.algorithm_version || 'ts-fsrs/6.0.0:FSRS-6'),
            String(l.before_state || '{}'),
            String(l.after_state || '{}'),
            String(l.details || '{}'),
            numOrNull(l.undone_at),
            numOrNull(l.before_stage),
            numOrNull(l.last_interval),
            numOrNull(l.duration_ms),
          );
          if (Number(res.changes) > 0) copiedReviews += 1;
        }
      }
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
    removableFolderIds: [...removableFolderIds],
  };
}

/**
 * 仅在「移除导出」已成功写入目标文件或合并到目标资料库后调用：
 * 将已导出的卡片及显式选中的文件夹从源资料库彻底移除，并清理孤立附件。
 */
export function removeExportedNodes(
  repository: Repository,
  exportedCardIds: string[],
  removableFolderIds: string[],
): { removed: number } {
  const removeSet = new Set<string>([
    ...exportedCardIds.filter(id => id && id !== 'folder:unfiled'),
    ...removableFolderIds.filter(id => id && id !== 'folder:unfiled'),
  ]);
  if (removeSet.size === 0) return { removed: 0 };

  repository.transaction(() => {
    const idList = [...removeSet];
    const idsJson = JSON.stringify(idList);
    const inRemoved = 'SELECT value FROM json_each(?)';

    // 若存在未被选中的子节点挂在即将移除的节点下，先将其提升到最近的存活祖先或默认文件夹
    const orphanedChildren = repository
      .query(
        `SELECT id, kind, parent_id FROM nodes
         WHERE deleted_at IS NULL AND parent_id IN (${inRemoved}) AND id NOT IN (${inRemoved})`,
      )
      .all(idsJson, idsJson) as Array<{ id: string; kind: string; parent_id: string | null }>;

    if (orphanedChildren.length > 0) {
      const parentLookup = repository.query('SELECT id, kind, parent_id, folder_id FROM nodes WHERE id=?');
      const findSurvivingParent = (
        startParent: string | null,
        childKind: string,
      ): { parentId: string | null; folderId: string | null } => {
        let cur = startParent;
        const visited = new Set<string>();
        while (cur && removeSet.has(cur) && !visited.has(cur)) {
          visited.add(cur);
          const row = parentLookup.get(cur) as { parent_id?: string | null } | undefined;
          cur = row?.parent_id ? String(row.parent_id) : null;
        }
        if (childKind === 'folder') return { parentId: cur, folderId: null };
        if (!cur) {
          const def = repository.ensureDefaultFolder();
          return { parentId: def, folderId: def };
        }
        const p = parentLookup.get(cur) as { kind?: string; folder_id?: string | null } | undefined;
        const fid = p?.kind === 'folder' ? cur : p?.folder_id ? String(p.folder_id) : repository.ensureDefaultFolder();
        return { parentId: cur, folderId: fid };
      };

      const updParent = repository.query('UPDATE nodes SET parent_id=?, folder_id=? WHERE id=?');
      for (const ch of orphanedChildren) {
        const dest = findSurvivingParent(ch.parent_id, ch.kind);
        updParent.run(dest.parentId, dest.folderId, ch.id);
      }
    }

    // 收集被移除节点引用的附件哈希
    const candidateHashes = new Set<string>();
    const nodeRows = repository
      .query(
        `SELECT id, parent_id, content, answer, content_objects, answer_objects FROM nodes WHERE id IN (${inRemoved})`,
      )
      .all(idsJson) as Row[];
    const parentById = new Map<string, string | null>();
    for (const r of nodeRows) {
      parentById.set(String(r.id), r.parent_id ? String(r.parent_id) : null);
      collectAssetHashesFromNode(r, candidateHashes);
    }
    if (hasTable(repository, 'node_assets')) {
      const naRows = repository
        .query(`SELECT asset_id FROM node_assets WHERE node_id IN (${inRemoved})`)
        .all(idsJson) as Array<{ asset_id: string }>;
      for (const r of naRows) candidateHashes.add(String(r.asset_id));
    }

    // 删除附属表记录
    for (const table of [
      'review_log',
      'review_log_node_rollup',
      'reading_log',
      'study_operations',
      'review_cards',
      'reading_state',
      'anki_review_log',
      'creation_undo',
      'node_tags',
      'node_assets',
      'external_links',
      'trash',
    ]) {
      if (table === 'review_log' || hasTable(repository, table)) {
        repository.query(`DELETE FROM ${table} WHERE node_id IN (${inRemoved})`).run(idsJson);
      }
    }
    if (hasTable(repository, 'card_relations')) {
      repository
        .query(`DELETE FROM card_relations WHERE parent_id IN (${inRemoved}) OR child_id IN (${inRemoved})`)
        .run(idsJson, idsJson);
    }
    if (hasTable(repository, 'deck_settings')) {
      repository.query(`DELETE FROM deck_settings WHERE folder_id IN (${inRemoved})`).run(idsJson);
    }
    repository.query(`UPDATE nodes SET source_id=NULL WHERE source_id IN (${inRemoved})`).run(idsJson);

    // 按深度从深到浅删除节点（子节点先于父节点）
    const depthOf = (id: string, seen = new Set<string>()): number => {
      if (seen.has(id)) return 0;
      seen.add(id);
      const pid = parentById.get(id) ?? null;
      return pid && removeSet.has(pid) ? depthOf(pid, seen) + 1 : 0;
    };
    const deleteOrder = [...idList].sort((a, b) => depthOf(b) - depthOf(a));
    const delNode = repository.query('DELETE FROM nodes WHERE id=?');
    for (const id of deleteOrder) {
      ftsIndexDelete(repository, id);
      delNode.run(id);
    }

    // 清理不再被任何剩余节点引用的孤立附件
    if (candidateHashes.size > 0 && hasTable(repository, 'assets')) {
      const assetsDir = join(repository.dataDir, 'assets');
      for (const hash of candidateHashes) {
        const usedByNode = repository
          .query(
            'SELECT 1 FROM nodes WHERE content LIKE ? OR answer LIKE ? OR content_objects LIKE ? OR answer_objects LIKE ? LIMIT 1',
          )
          .get(...(Array(4).fill('%' + hash + '%') as SqlVal[]));
        if (usedByNode) continue;
        const usedByJoin = hasTable(repository, 'node_assets')
          ? repository.query('SELECT 1 FROM node_assets WHERE asset_id=? LIMIT 1').get(hash)
          : null;
        if (usedByJoin) continue;
        const row = repository.query('SELECT relative_path AS path FROM assets WHERE id=?').get(hash) as
          | { path?: string }
          | undefined;
        if (row?.path) {
          try {
            const file = join(assetsDir, row.path);
            if (existsSync(file)) rmSync(file, { force: true });
          } catch {
            // 物理附件可能已不存在
          }
        }
        repository.query('DELETE FROM assets WHERE id=?').run(hash);
      }
    }
  });

  return { removed: exportedCardIds.length };
}
