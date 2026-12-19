/** 管理资料库附件的登记、使用统计与回收站中的文件状态。 */
import { excludeCacheReferences } from './cache-references';
import { t } from '../../core/i18n';
import {
  constants,
  closeSync,
  copyFileSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { dirname, extname, join } from 'node:path';
import type { Asset } from '../../core/model';
import type { SqlCore } from '../connection';

/** 旧库尚未生成本机快照时不访问其关联表。 */
export function hasSnapshotAssets(sql: Pick<SqlCore, 'query'>): boolean {
  return !!sql.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='local_snapshot_assets'").get();
}

type TrashedAsset = Asset & { trashedAt: number; trashName: string };
type TrashMove = { entry: TrashedAsset; sourcePath: string; reuse: boolean };
type AssetTransition =
  | { kind: 'trash'; moves: TrashMove[] }
  | { kind: 'purge'; entry: TrashedAsset }
  | { kind: 'restore'; entry: TrashedAsset; target: string; targetExisted: boolean };

function absent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}
function removeFile(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (!absent(error)) throw error;
  }
}
function fileSize(path: string): number | null {
  try {
    const info = lstatSync(path);
    if (!info.isFile()) throw Error(t('附件路径不是文件。'));
    return info.size;
  } catch (error) {
    if (absent(error)) return null;
    throw error;
  }
}
function hashFile(path: string): string {
  const hash = createHash('sha256'),
    buffer = Buffer.allocUnsafe(128 * 1024),
    fd = openSync(path, 'r');
  try {
    for (let n = readSync(fd, buffer); n > 0; n = readSync(fd, buffer)) hash.update(buffer.subarray(0, n));
    return hash.digest('hex');
  } finally {
    closeSync(fd);
  }
}
function sameFile(left: string, right: string): boolean {
  const size = fileSize(left);
  return size !== null && size === fileSize(right) && hashFile(left) === hashFile(right);
}
function segments(path: unknown): string[] {
  if (typeof path !== 'string') throw Error(t('附件路径无效。'));
  const parts = path.split(/[\\/]/);
  if (parts.some(part => !part || /[<>:"|?*]|[. ]$/.test(part) || [...part].some(char => char.charCodeAt(0) < 32)))
    throw Error(t('附件路径无效。'));
  return parts;
}

const legacyAssetRef = /\[\[asset:([^|\]]+)/g;

export function extractNodeAssetIds(
  content: string,
  answer: string,
  contentObjects: string,
  answerObjects: string,
): string[] {
  const ids = new Set<string>();
  for (const encoded of [contentObjects, answerObjects]) {
    if (!encoded || encoded === '[]') continue;
    try {
      const parsed = JSON.parse(encoded) as Array<{ embed?: { assetId?: string } }>;
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          const id = item?.embed?.assetId;
          if (typeof id === 'string' && id) ids.add(id);
        }
      }
    } catch {
      // 历史损坏对象数组跳过，不阻塞其余附件引用提取
    }
  }
  for (const text of [content, answer]) {
    if (!text || !text.includes('[[asset:')) continue;
    legacyAssetRef.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = legacyAssetRef.exec(text)) !== null) {
      if (match[1]) ids.add(match[1]);
    }
  }
  return [...ids];
}

type NodeAssetWrite =
  | 'DELETE FROM node_assets WHERE node_id=?'
  | 'INSERT OR IGNORE INTO node_assets(node_id,asset_id) VALUES(?,?)';

export function syncNodeAssets(
  sql: { query(text: NodeAssetWrite): Pick<ReturnType<SqlCore['query']>, 'run'> },
  nodeId: string,
  body: { content: string; answer: string; content_objects: string; answer_objects: string },
): void {
  sql.query('DELETE FROM node_assets WHERE node_id=?').run(nodeId);
  const ids = extractNodeAssetIds(body.content, body.answer, body.content_objects, body.answer_objects);
  if (!ids.length) return;
  const insert = sql.query('INSERT OR IGNORE INTO node_assets(node_id,asset_id) VALUES(?,?)');
  for (const assetId of ids) insert.run(nodeId, assetId);
}

export class AssetRepository {
  constructor(
    private readonly sql: SqlCore,
    private readonly dataDir: string,
    private readonly trashDir: string,
  ) {}

  registerAsset(asset: Asset): void {
    this.sql
      .query('INSERT OR IGNORE INTO assets VALUES(?,?,?,?,?)')
      .run(asset.id, asset.filename, asset.mime, asset.size, asset.relativePath);
  }

  getAsset(id: string): Asset | null {
    return this.sql
      .query('SELECT id,filename,mime,size,relative_path AS relativePath FROM assets WHERE id=?')
      .get(id) as Asset | null;
  }

  // 只确认本机能重新提供的缓存。保守保留全部历史版本，包括未应用的分支。
  cacheCandidates(ids: unknown): string[] {
    if (!Array.isArray(ids) || ids.length > 64 || !ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)))
      return [];
    return this.sql.transaction(() => {
      if (this.readJson(this.journal) !== undefined) return [];
      const free = new Set<string>(ids);
      for (const entry of this.readManifest()) free.delete(entry.id);
      for (const id of free) {
        const asset = this.getAsset(id);
        if (
          !asset ||
          !/^([a-f0-9]{64})(\.[a-z0-9.]{1,11})?$/i.test(asset.relativePath) ||
          !asset.relativePath.startsWith(id) ||
          this.sql
            .query(
              'SELECT 1 FROM node_assets WHERE asset_id=? UNION ALL SELECT 1 FROM local_snapshot_assets WHERE asset_id=? LIMIT 1',
            )
            .get(id, id)
        )
          free.delete(id);
      }
      if (!free.size) return [];
      if (!excludeCacheReferences(this.sql, free)) return [];
      for (const id of free) this.verifySnapshotAsset(id);
      return [...free];
    });
  }

  verifySnapshotAsset(id: string): void {
    const entry = this.getAsset(id);
    if (!entry) throw Error(t('附件缺失'));
    const file = this.assetFile(entry.relativePath);
    if (fileSize(file) !== entry.size || hashFile(file) !== id) throw Error(t('附件缺失'));
  }

  private get trashFolder() {
    return join(this.trashDir, 'assets');
  }
  private get manifest() {
    return join(this.trashFolder, 'manifest.json');
  }
  private get journal() {
    return join(this.trashFolder, 'pending.json');
  }
  private readJson(path: string): unknown {
    try {
      return JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      if (absent(error)) return undefined;
      throw error;
    }
  }
  private writeJson(path: string, value: unknown): void {
    mkdirSync(this.trashFolder, { recursive: true });
    const temporary = path + '.tmp';
    writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8');
    renameSync(temporary, path);
  }
  private validateEntry(value: unknown): TrashedAsset {
    const asset = value as TrashedAsset | null;
    if (
      !asset ||
      typeof asset.id !== 'string' ||
      !asset.id ||
      typeof asset.filename !== 'string' ||
      typeof asset.mime !== 'string' ||
      !Number.isSafeInteger(asset.size) ||
      asset.size < 0 ||
      !Number.isFinite(asset.trashedAt) ||
      segments(asset.trashName).length !== 1
    )
      throw Error(t('附件回收站清单无效。'));
    segments(asset.relativePath);
    return asset;
  }
  private readManifest(): TrashedAsset[] {
    const value = this.readJson(this.manifest);
    if (value === undefined) return [];
    if (!Array.isArray(value)) throw Error(t('附件回收站清单无效。'));
    return value.map(value => this.validateEntry(value));
  }
  private assetFile(relativePath: string) {
    const names = segments(relativePath);
    const filename = names.pop()!;
    let folder = join(this.dataDir, 'assets');
    for (const name of names) {
      folder = join(folder, name);
      try {
        if (!lstatSync(folder).isDirectory()) throw Error(t('附件路径无效。'));
      } catch (error) {
        if (!absent(error)) throw error;
      }
    }
    return join(folder, filename);
  }
  private archiveFile(entry: TrashedAsset) {
    return join(this.trashFolder, entry.trashName);
  }
  private restoreStage(target: string, entry: TrashedAsset): string {
    const name = createHash('sha256').update(entry.trashName).digest('hex').slice(0, 20);
    return join(dirname(target), '.asset-restore-' + name);
  }
  private writeTrashList(current: TrashedAsset[], next: TrashedAsset[]): void {
    if (current.length !== next.length || current.some((entry, index) => entry !== next[index]))
      this.writeJson(this.manifest, next);
  }

  private recoverTrash(): void {
    const raw = this.readJson(this.journal);
    if (raw === undefined) return;
    if (!raw || typeof raw !== 'object') throw Error(t('附件回收站清单无效。'));
    const pending = raw as AssetTransition,
      entries = this.readManifest();
    if (pending.kind === 'trash' && Array.isArray(pending.moves)) {
      const moves = pending.moves.map(move => {
        if (typeof move?.reuse !== 'boolean') throw Error(t('附件回收站清单无效。'));
        segments(move.sourcePath);
        return { entry: this.validateEntry(move.entry), sourcePath: move.sourcePath, reuse: move.reuse };
      });
      const staged = new Set(moves.filter(move => !move.reuse).map(move => move.entry.trashName));
      const retained = entries.filter(entry => !staged.has(entry.trashName));
      const archived = moves.map(move => move.entry).filter(entry => !this.getAsset(entry.id));
      for (const entry of archived)
        if (fileSize(this.archiveFile(entry)) === null) throw Error(t('回收站里的附件文件已丢失。'));
      const result = [
        ...retained,
        ...archived
          .filter(entry => staged.has(entry.trashName))
          .map(entry => entries.find(old => old.trashName === entry.trashName) ?? entry),
      ];
      this.writeTrashList(entries, result);
      const committed = new Set(archived.map(entry => entry.trashName));
      for (const { entry, sourcePath, reuse } of moves) {
        const archive = this.archiveFile(entry),
          source = this.assetFile(sourcePath);
        if (committed.has(entry.trashName)) {
          if (sameFile(source, archive)) removeFile(source);
        } else if (!reuse) removeFile(archive);
      }
    } else if (pending.kind === 'restore') {
      const entry = this.validateEntry(pending.entry),
        archive = this.archiveFile(entry),
        target = this.assetFile(pending.target);
      const stage = this.restoreStage(target, entry);
      if (typeof pending.targetExisted !== 'boolean') throw Error(t('附件回收站清单无效。'));
      const active = this.getAsset(entry.id);
      const restored =
        active?.relativePath === pending.target &&
        fileSize(target) !== null &&
        (fileSize(archive) === null || sameFile(target, archive));
      const next = entries.filter(item => item.trashName !== entry.trashName);
      if (restored) {
        this.writeTrashList(entries, next);
        removeFile(archive);
      } else {
        if (!pending.targetExisted && !active && sameFile(target, archive)) removeFile(target);
        if (next.length === entries.length) this.writeJson(this.manifest, [...entries, entry]);
      }
      removeFile(stage);
    } else if (pending.kind === 'purge') {
      const entry = this.validateEntry(pending.entry);
      if (!entries.some(item => item.trashName === entry.trashName)) {
        try {
          if (fileSize(this.archiveFile(entry)) !== null) this.checkAssetPurge(entry);
          removeFile(this.archiveFile(entry));
        } catch (error) {
          this.writeJson(this.manifest, [...entries, entry]);
          removeFile(this.journal);
          throw error;
        }
      }
    } else throw Error(t('附件回收站清单无效。'));
    removeFile(this.journal);
  }
  private readAssetTrash(): TrashedAsset[] {
    this.recoverTrash();
    return this.readManifest();
  }

  private usage(limit: number) {
    const snapshots = hasSnapshotAssets(this.sql);
    // 汇总表已计入卡片引用，只补算仅由本机快照持有的不同附件。
    const summary = this.sql
      .query(`SELECT total_count,total_bytes,total_count-ref_count AS unused_count,total_bytes-ref_bytes AS unused_bytes
      FROM asset_totals WHERE id=1`)
      .get()!;
    const held = snapshots
      ? this.sql
          .query(`SELECT count(*) AS n,coalesce(sum(size),0) AS bytes FROM assets a
          WHERE a.id IN (SELECT asset_id FROM local_snapshot_assets)
          AND NOT EXISTS(SELECT 1 FROM node_assets WHERE asset_id=a.id)`)
          .get()
      : undefined;
    const rows = this.sql
      .query(`SELECT a.id,a.filename,a.mime,a.size,a.relative_path AS relativePath FROM assets a
      WHERE NOT EXISTS(SELECT 1 FROM node_assets na WHERE na.asset_id=a.id)
      ${snapshots ? 'AND NOT EXISTS(SELECT 1 FROM local_snapshot_assets WHERE asset_id=a.id)' : ''}
      ORDER BY a.size DESC,a.filename LIMIT ?`)
      .all(limit) as Asset[];
    return {
      count: Number(summary.total_count),
      bytes: Number(summary.total_bytes),
      unused: Number(summary.unused_count) - Number(held?.n ?? 0),
      unusedBytes: Number(summary.unused_bytes) - Number(held?.bytes ?? 0),
      items: rows,
    };
  }
  assetUsage(limit = 200) {
    const usage = this.usage(limit);
    const trashedItems = this.trashedAssets();
    return { ...usage, trashed: trashedItems.length, trashedItems };
  }
  unusedAssets(limit = 200) {
    const { unused, unusedBytes, items } = this.usage(limit);
    return { total: unused, bytes: unusedBytes, items };
  }
  trashUnusedAssets() {
    const entries = this.readAssetTrash();
    let pending = false,
      result;
    try {
      result = this.sql.transaction(() => {
        const moves: TrashMove[] = [];
        const previous = new Map(entries.map(entry => [entry.id, entry]));
        let bytes = 0,
          missing = 0;
        for (const asset of this.unusedAssets(10000).items) {
          const source = this.assetFile(asset.relativePath),
            prior = previous.get(asset.id);
          if (fileSize(source) === null) {
            missing++;
            continue;
          }
          if (prior && !sameFile(source, this.archiveFile(prior))) throw Error(t('附件回收站已有不同内容的附件。'));
          const entry = prior ?? {
            ...asset,
            trashedAt: Date.now(),
            trashName: randomUUID() + extname(asset.relativePath),
          };
          moves.push({ entry, sourcePath: asset.relativePath, reuse: !!prior });
          bytes += asset.size;
        }
        if (moves.length) {
          this.writeJson(this.journal, { kind: 'trash', moves } satisfies AssetTransition);
          pending = true;
          for (const { entry, sourcePath, reuse } of moves) {
            if (!reuse) copyFileSync(this.assetFile(sourcePath), this.archiveFile(entry), constants.COPYFILE_EXCL);
            this.sql.query('DELETE FROM assets WHERE id=?').run(entry.id);
          }
          const next = [...entries, ...moves.filter(move => !move.reuse).map(move => move.entry)];
          this.writeTrashList(entries, next);
        }
        return { moved: moves.length, bytes, missing };
      });
    } catch (error) {
      if (pending) this.recoverTrash();
      throw error;
    }
    if (pending) this.recoverTrash();
    return result;
  }
  trashedAssets() {
    return this.readAssetTrash().map(({ id, filename, mime, size, trashedAt }) => ({
      id,
      filename,
      mime,
      size,
      trashedAt,
    }));
  }
  restoreAsset(id: string) {
    const entries = this.readAssetTrash(),
      entry = entries.find(item => item.id === id);
    if (!entry) throw Error(t('回收站里没有这个附件。'));
    const archive = this.archiveFile(entry),
      relativePath = this.getAsset(id)?.relativePath ?? entry.relativePath;
    const target = this.assetFile(relativePath);
    if (fileSize(archive) === null) throw Error(t('回收站里的附件文件已丢失。'));
    const targetExisted = fileSize(target) !== null;
    if (targetExisted && !sameFile(target, archive)) throw Error(t('恢复位置已有不同内容的附件。'));
    this.writeJson(this.journal, {
      kind: 'restore',
      entry,
      target: relativePath,
      targetExisted,
    } satisfies AssetTransition);
    try {
      this.sql.transaction(() => {
        if (!targetExisted) {
          mkdirSync(dirname(target), { recursive: true });
          const stage = this.restoreStage(target, entry);
          copyFileSync(archive, stage, constants.COPYFILE_EXCL);
          try {
            linkSync(stage, target);
          } catch (error) {
            if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'EXDEV'].includes((error as NodeJS.ErrnoException)?.code ?? ''))
              throw error;
            copyFileSync(stage, target, constants.COPYFILE_EXCL);
          }
        }
        this.registerAsset({ ...entry, relativePath });
        this.writeJson(
          this.manifest,
          entries.filter(item => item !== entry),
        );
      });
    } finally {
      this.recoverTrash();
    }
    return true;
  }
  private checkAssetPurge(entry: TrashedAsset): void {
    const { id } = entry;
    const referenced =
      this.sql.query('SELECT 1 FROM node_assets WHERE asset_id=? LIMIT 1').get(id) ||
      (hasSnapshotAssets(this.sql) &&
        this.sql.query('SELECT 1 FROM local_snapshot_assets WHERE asset_id=? LIMIT 1').get(id));
    const active = this.getAsset(id);
    if (referenced && (!active || !sameFile(this.assetFile(active.relativePath), this.archiveFile(entry))))
      throw Error(t('附件仍被卡片引用，请先恢复。'));
  }
  purgeTrashedAsset(id: string) {
    const entries = this.readAssetTrash(),
      entry = entries.find(item => item.id === id);
    if (!entry) throw Error(t('回收站里没有这个附件。'));
    return this.sql.transaction(() => {
      this.checkAssetPurge(entry);
      this.writeJson(this.journal, { kind: 'purge', entry } satisfies AssetTransition);
      try {
        this.writeJson(
          this.manifest,
          entries.filter(item => item !== entry),
        );
      } finally {
        this.recoverTrash();
      }
      return true;
    });
  }
}
