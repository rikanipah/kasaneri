/** 按同一次删除操作保存、恢复和彻底清除节点子树。 */

import { readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { projectStoredDocuments, type StoredDocuments } from '../../content/document';
import { assertHoldBatchAllowed } from '../../core/hold-guard';
import { t } from '../../core/i18n';
import type { Material } from '../../core/model';
import { DEFAULT_SETTINGS } from '../../core/settings';
import type { Repository } from '../database';
import { ftsIndexDelete } from '../fts-sync';
import { AssetCleanup } from './asset-cleanup';

type TrashRepository = Pick<
  Repository,
  | 'dataDir'
  | 'db'
  | 'trashDir'
  | 'query'
  | 'transaction'
  | 'getNode'
  | 'ensureDefaultFolder'
  | 'move'
  | 'setSetting'
  | 'getSetting'
  | 'directory'
>;

type PromotedChildren = {
  parentId: string | null;
  ids: string[];
  reviewEnabled: number | null;
  readingEnabled: number | null;

  destinations?: ReadonlyMap<string, string | null>;
};
const promotionKey = (id: string) => 'trashPromotedChildren:' + id;

// 旧版提升记录按子卡编号存普通对象，早期记录只有公共父级。
function readPromotion(value: unknown): PromotedChildren | null {
  if (!value) return null;
  const row = value as Omit<PromotedChildren, 'destinations'> & { destinations?: unknown };
  const destinations = new Map<string, string | null>();
  if (row.destinations && typeof row.destinations === 'object') {
    for (const [id, target] of Object.entries(row.destinations)) {
      if (target === null || typeof target === 'string') destinations.set(id, target);
    }
  }
  return { ...row, destinations };
}

type TrashSnapshot = Pick<StoredDocuments, 'content' | 'answer' | 'content_objects' | 'answer_objects'> & {
  id: string;
  parent_id: string | null;
  title: string;
  kind: Material['kind'];
};

export class TrashStore {
  readonly orphanAssets: AssetCleanup;
  constructor(private readonly repository: TrashRepository) {
    this.orphanAssets = new AssetCleanup(repository);
  }

  private softDelete(id: string): void {
    this.repository.query('UPDATE nodes SET deleted_at=? WHERE id=?').run(new Date().toISOString(), id);
    this.repository.query('UPDATE review_cards SET enabled=0 WHERE node_id=?').run(id);
    this.repository.query('UPDATE reading_state SET enabled=0 WHERE node_id=?').run(id);
  }

  // 清空 deleted_at 会触发 sync_content_after_restore 删除快照，必须先读取删除前的队列开关。
  private deletedQueues(id: string) {
    return this.repository
      .query(
        'SELECT review AS reviewEnabled,reading AS readingEnabled FROM sync_content_deleted_schedule WHERE node_id=?',
      )
      .get(id) as Pick<PromotedChildren, 'reviewEnabled' | 'readingEnabled'> | undefined;
  }

  private reenable(
    id: string,
    kind: string,
    queues?: Pick<PromotedChildren, 'reviewEnabled' | 'readingEnabled'>,
  ): void {
    // 从回收站还原并不等于取消留存。保持两个队列关闭，原身份由取消留存时恢复。
    if (this.repository.query("SELECT 1 FROM node_tags WHERE node_id=? AND tag='hold'").get(id)) return;
    if (queues) {
      // 只恢复已有排程的开关，不重建已清除的历史或排程记录。
      if (queues.reviewEnabled !== null)
        this.repository
          .query('UPDATE review_cards SET enabled=?,revision=revision+1 WHERE node_id=?')
          .run(queues.reviewEnabled, id);
      if (queues.readingEnabled !== null)
        this.repository
          .query('UPDATE reading_state SET enabled=?,revision=revision+1 WHERE node_id=?')
          .run(queues.readingEnabled, id);
      return;
    }
    // 历史删除条目可能尚无开关快照。
    if (kind === 'cloze')
      this.repository.query('UPDATE review_cards SET enabled=1,revision=revision+1 WHERE node_id=?').run(id);
    else if (kind !== 'folder')
      this.repository.query('UPDATE reading_state SET enabled=1,revision=revision+1 WHERE node_id=?').run(id);
  }
  private recordTrash(id: string, parentId: string | null, stamp: number): void {
    const row = this.repository
      .query('SELECT id,parent_id,kind,title,content,answer,content_objects,answer_objects FROM nodes WHERE id=?')
      .get(id) as TrashSnapshot | undefined;
    if (!row) return;
    this.repository
      .query(`INSERT INTO trash(node_id,deleted_at,parent_id,kind,title,restored_at,purged_at)
      VALUES(?,?,?,?,?,NULL,NULL)
      ON CONFLICT(node_id) DO UPDATE SET deleted_at=excluded.deleted_at,parent_id=excluded.parent_id,
        kind=excluded.kind,title=excluded.title,restored_at=NULL,purged_at=NULL`)
      .run(id, stamp, parentId, row.kind, row.title);
    this.writeTrashFile(row, stamp);
  }
  removeSyncedNode(node: Material): void {
    if (node.id === 'folder:unfiled' || node.hasChildren) throw Error(t('此卡片暂时不能应用对端删除。'));
    this.softDelete(node.id);
    this.recordTrash(node.id, node.parentId, Date.now());
  }
  remove(
    id: string,
    mode: 'single' | 'branch' = 'branch',
  ): { parentId: string | null; destinationId: string | null; children: number } {
    return this.repository.transaction(() => {
      const node = this.repository.getNode(id);
      if (!node) throw Error(t('项目已删除。'));
      const children = Number(
        this.repository.query('SELECT count(*) AS n FROM nodes WHERE parent_id=? AND deleted_at IS NULL').get(id)!.n,
      );
      const stamp = Date.now();
      if (mode === 'single' && node.kind === 'folder' && id === 'folder:unfiled')
        throw Error(t('「默认」文件夹不能只删文件夹。'));
      if (mode === 'single') {
        const rows = this.repository
          .query('SELECT id,kind FROM nodes WHERE parent_id=? AND deleted_at IS NULL ORDER BY position,id')
          .all(id) as Array<{ id: string; kind: string }>;
        const ids = rows.map(row => String(row.id));
        const fallback =
          node.parentId === null && rows.some(row => row.kind !== 'folder')
            ? this.repository.ensureDefaultFolder()
            : null;
        const destinations = new Map<string, string | null>();
        for (const row of rows) {
          const childId = String(row.id);
          const target = row.kind === 'folder' ? node.parentId : (node.parentId ?? fallback);
          destinations.set(childId, target);
          this.repository.move(childId, target, { expectedParentId: id });
        }
        const enabled = (table: 'review_cards' | 'reading_state') => {
          const row = this.repository.query(`SELECT enabled FROM ${table} WHERE node_id=?`).get(id);
          return row ? Number(row.enabled) : null;
        };
        const promotion: PromotedChildren = {
          parentId: node.parentId,
          ids,
          reviewEnabled: enabled('review_cards'),
          readingEnabled: enabled('reading_state'),
          destinations,
        };
        this.repository.setSetting(promotionKey(id), { ...promotion, destinations: Object.fromEntries(destinations) });
        this.softDelete(id);
        this.recordTrash(id, node.parentId, stamp);
        return { parentId: node.parentId, destinationId: fallback ?? node.parentId, children };
      }

      const descendants = this.repository
        .query(`WITH RECURSIVE tree(id) AS (
          SELECT id FROM nodes WHERE parent_id=? AND deleted_at IS NULL
          UNION ALL SELECT n.id FROM nodes n JOIN tree t ON n.parent_id=t.id WHERE n.deleted_at IS NULL)
        SELECT id FROM tree`)
        .all(id) as Array<{ id: string }>;
      for (const item of descendants) {
        const childId = String(item.id);
        this.softDelete(childId);
        this.recordTrash(childId, id, stamp);
      }
      this.softDelete(id);
      this.recordTrash(id, node.parentId, stamp);

      if (id === 'folder:unfiled') this.repository.ensureDefaultFolder('');
      return { parentId: node.parentId, destinationId: node.kind === 'folder' ? null : node.parentId, children };
    });
  }

  private writeTrashFile(row: TrashSnapshot, deletedAt: number): void {
    try {
      const stamp = new Date(deletedAt).toISOString().replace(/[:.]/g, '-');
      const { content, answer } = projectStoredDocuments(row);
      const body = [
        '<!-- kasaneri trash -->',
        '# ' + String(row.title),
        '',
        t('- 卡片编号：{0}', String(row.id)),
        t('- 类型：{0}', String(row.kind)),
        t('- 删除时间：{0}', new Date(deletedAt).toISOString()),
        t('- 原父级：{0}', row.parent_id ? String(row.parent_id) : '（无）'),
        '',
        t('## 正文'),
        '',
        content,
        '',
        t('## 答案'),
        '',
        answer,
        '',
      ].join('\n');
      writeFileSync(
        join(this.repository.trashDir, stamp + '-' + encodeURIComponent(String(row.id)) + '.md'),
        body,
        'utf8',
      );
    } catch (error) {
      console.error('[trash-snapshot-write]', error);
    }
  }
  removeBatch(ids: readonly string[], mode: 'single' | 'branch' = 'branch') {
    return this.repository.transaction(() => {
      const { cardIds, holdIds } = this.repository.directory.listActiveCardHoldState(ids);
      assertHoldBatchAllowed(cardIds, holdIds, 'delete');
      const roots = this.repository.directory.removalRoots([...new Set(ids)]).filter(row => row.isRoot);
      return roots.map(row => this.remove(row.id, mode));
    });
  }

  private removeTrashFiles(ids: string[]): void {
    if (!ids.length) return;
    const directory = this.repository.trashDir;
    let names: string[];
    try {
      names = readdirSync(directory);
    } catch {
      return;
    }
    for (const id of ids) {
      const encoded = '-' + encodeURIComponent(id) + '.md',
        legacy = '-' + id + '.md';
      const index = names.findIndex(file => file.endsWith(encoded) || file.endsWith(legacy));
      if (index < 0) continue;
      try {
        rmSync(join(directory, names[index]), { force: true });
        names.splice(index, 1);
      } catch {
        // 备份文件可能已被外部移除
      }
    }
  }
  private pruneTrashFiles(cutoff: number): number {
    let removed = 0;
    try {
      for (const name of readdirSync(this.repository.trashDir)) {
        if (!name.endsWith('.md')) continue;
        const file = join(this.repository.trashDir, name);
        try {
          if (statSync(file).mtimeMs <= cutoff) {
            rmSync(file, { force: true });
            removed++;
          }
        } catch {
          // 单个过期备份文件已被移除或占用时继续清理其余文件
        }
      }
    } catch {
      // 垃圾桶备份目录尚未创建时返回 0
    }
    return removed;
  }

  get(id: string) {
    return this.repository
      .query(`SELECT node_id AS nodeId,deleted_at AS deletedAt,parent_id AS parentId,kind,title
      FROM trash WHERE node_id=? AND restored_at IS NULL AND purged_at IS NULL`)
      .get(id);
  }
  list(limit = 200) {
    return this.repository
      .query(`SELECT t.node_id AS nodeId,t.deleted_at AS deletedAt,t.parent_id AS parentId,t.kind,t.title,
        n.content,n.answer,COALESCE(p.title,?) AS parentTitle,
        (SELECT count(*) FROM trash WHERE parent_id=t.node_id AND restored_at IS NULL AND purged_at IS NULL) AS childCount
      FROM trash t JOIN nodes n ON n.id=t.node_id LEFT JOIN nodes p ON p.id=t.parent_id
      WHERE t.restored_at IS NULL AND t.purged_at IS NULL AND n.deleted_at IS NOT NULL
      ORDER BY t.deleted_at DESC LIMIT ?`)
      .all(t('未归类'), limit) as Array<{
      nodeId: string;
      deletedAt: number;
      parentId: string | null;
      kind: Material['kind'];
      title: string;
      content: string;
      answer: string;
      parentTitle: string;
      childCount: number;
    }>;
  }

  private restoreBatch(rootId: string, now: string, at: number): string[] {
    // 恢复前批量读出队列快照。仅用关联键判断有无快照，两列都为 NULL 也可能是有效记录。
    const pending = this.repository
      .query(`SELECT n.id,n.kind,s.node_id AS snapshotId,s.review AS reviewEnabled,s.reading AS readingEnabled
      FROM trash t JOIN nodes n ON n.id=t.node_id
      LEFT JOIN sync_content_deleted_schedule s ON s.node_id=t.node_id
      WHERE t.parent_id=? AND t.restored_at IS NULL AND t.purged_at IS NULL AND t.node_id<>?`)
      .all(rootId, rootId) as Array<
      { id: string; kind: string; snapshotId: string | null } & Pick<
        PromotedChildren,
        'reviewEnabled' | 'readingEnabled'
      >
    >;
    const restored: string[] = [];
    for (const item of pending) {
      const target = item.id;
      this.repository.query('UPDATE nodes SET deleted_at=NULL,updated_at=? WHERE id=?').run(now, target);
      this.reenable(target, item.kind, item.snapshotId === null ? undefined : item);
      this.repository.query('UPDATE trash SET restored_at=? WHERE node_id=?').run(at, target);
      restored.push(target);
    }
    return restored;
  }
  restore(id: string): { parentId: string | null; title: string } {
    const { parentId, title, snapshots } = this.repository.transaction(() => {
      const row = this.repository.query('SELECT * FROM nodes WHERE id=?').get(id);
      const entry = this.get(id);
      const now = new Date().toISOString(),
        at = Date.now();

      if (id === 'folder:unfiled') {
        const defaultId = this.repository.ensureDefaultFolder('');
        const snapshots = this.restoreBatch(id, now, at);
        this.repository.query('UPDATE trash SET restored_at=? WHERE node_id=?').run(at, id);
        const folder = this.repository.query('SELECT title FROM nodes WHERE id=?').get(defaultId) as
          | { title?: string }
          | undefined;
        return { parentId: defaultId, title: String(folder?.title || t('默认')), snapshots };
      }
      if (!row || !row.deleted_at || !entry) throw Error(t('垃圾桶里没有这张卡片。'));

      const promotion = readPromotion(this.repository.getSetting(promotionKey(id)));
      const queues = promotion ?? this.deletedQueues(id);
      const snapshots = promotion ? [] : this.restoreBatch(id, now, at);

      const parent = row.parent_id
        ? this.repository.query('SELECT id,deleted_at FROM nodes WHERE id=?').get(String(row.parent_id))
        : null;
      const parentId = row.parent_id
        ? parent && !parent.deleted_at
          ? String(row.parent_id)
          : this.repository.ensureDefaultFolder()
        : String(row.kind) === 'folder'
          ? null
          : this.repository.ensureDefaultFolder();
      this.repository
        .query('UPDATE nodes SET deleted_at=NULL,parent_id=?,updated_at=? WHERE id=?')
        .run(parentId, now, id);
      this.syncRestoredSubtreeFolders(id);
      if (promotion) {
        for (const childId of promotion.ids) {
          const from = promotion.destinations?.get(childId) ?? promotion.parentId;
          if (this.repository.getNode(childId)?.parentId === from)
            this.repository.move(childId, id, { expectedParentId: from });
        }
        this.repository.query('DELETE FROM settings WHERE key=?').run(promotionKey(id));
      }
      this.reenable(id, String(row.kind), queues);
      this.repository.query('UPDATE trash SET restored_at=? WHERE node_id=?').run(at, id);
      return { parentId, title: String(row.title), snapshots: [...snapshots, id] };
    });
    this.removeTrashFiles(snapshots);
    return { parentId, title };
  }

  private syncRestoredSubtreeFolders(rootId: string): void {
    this.repository
      .query(`WITH RECURSIVE tree(id,kind,folder_id) AS (
      SELECT n.id,n.kind,
        CASE WHEN n.kind='folder' THEN NULL WHEN p.kind='folder' THEN p.id ELSE p.folder_id END
      FROM nodes n LEFT JOIN nodes p ON p.id=n.parent_id WHERE n.id=?
      UNION ALL
      SELECT c.id,c.kind,
        CASE WHEN c.kind='folder' THEN NULL WHEN t.kind='folder' THEN t.id ELSE t.folder_id END
      FROM nodes c JOIN tree t ON c.parent_id=t.id
    )
    UPDATE nodes SET folder_id=(SELECT tree.folder_id FROM tree WHERE tree.id=nodes.id)
    WHERE id IN (SELECT id FROM tree)`)
      .run(rootId);
  }
  purge(id: string): void {
    const { purged, finish } = this.repository.transaction(() => {
      const row = this.repository.query('SELECT deleted_at FROM nodes WHERE id=?').get(id);
      if (!row?.deleted_at || !this.get(id)) throw Error(t('垃圾桶里没有这张卡片。'));

      const targets = (
        this.repository
          .query(`WITH RECURSIVE tree(id,depth) AS (SELECT id,0 FROM nodes WHERE id=?
           UNION ALL SELECT n.id,depth+1 FROM nodes n JOIN tree t ON n.parent_id=t.id WHERE n.deleted_at IS NOT NULL)
         SELECT id FROM tree ORDER BY depth DESC`)
          .all(id) as Array<{ id: string }>
      ).map(item => String(item.id));
      const ids = JSON.stringify(targets),
        targetIds = 'SELECT value FROM json_each(?)';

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
        'external_links',
      ]) {
        this.repository.query(`DELETE FROM ${table} WHERE node_id IN (${targetIds})`).run(ids);
      }
      this.repository.query(`DELETE FROM deck_settings WHERE folder_id IN (${targetIds})`).run(ids);

      this.repository.query(`UPDATE nodes SET source_id=NULL WHERE source_id IN (${targetIds})`).run(ids);

      const queued = this.orphanAssets.capture(ids);
      for (const target of targets) {
        this.repository.query('DELETE FROM settings WHERE key=?').run(promotionKey(target));
        this.repository.query('DELETE FROM settings WHERE key=?').run('syncContentEditChoice:' + target);
        ftsIndexDelete(this.repository, target);
        this.repository.query('DELETE FROM nodes WHERE id=?').run(target);
      }
      this.repository.query(`UPDATE trash SET purged_at=? WHERE node_id IN (${targetIds})`).run(Date.now(), ids);
      return { purged: targets, finish: queued ? this.orphanAssets.finalize() : undefined };
    });
    finish?.();
    if (!this.repository.db.isTransaction) this.removeTrashFiles(purged);
    else
      setImmediate(() => {
        if (!this.repository.db.isOpen || this.repository.db.isTransaction) return;
        const ids = this.repository
          .query(
            'SELECT node_id FROM trash WHERE purged_at IS NOT NULL AND node_id IN (SELECT value FROM json_each(?))',
          )
          .all(JSON.stringify(purged));
        this.removeTrashFiles(ids.map(row => String(row.node_id)));
      }).unref();
  }

  cleanup(now = Date.now(), retentionDays = DEFAULT_SETTINGS.trashRetentionDays): { purged: number } {
    const day = 86400000,
      cutoff = now - Math.max(1, retentionDays) * day;
    const expired = this.repository
      .query(`SELECT t.node_id AS nodeId FROM trash t JOIN nodes n ON n.id=t.node_id
      WHERE n.deleted_at IS NOT NULL AND t.restored_at IS NULL AND t.purged_at IS NULL AND t.deleted_at<=?`)
      .all(cutoff) as Array<{ nodeId: string }>;
    let purged = 0;
    let failed = false;
    for (const item of expired) {
      try {
        this.purge(item.nodeId);
        purged++;
      } catch (error) {
        failed = true;
        console.error('[trash-cleanup-purge]', item.nodeId, error);
      }
    }

    this.orphanAssets.retry();
    // 清理事务未提交时，按修改时间扫描会误删仍可恢复的快照。
    if (!failed && !this.repository.db.isTransaction) this.pruneTrashFiles(cutoff);
    return { purged };
  }
}
