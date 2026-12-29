/** 生成、校验和恢复包含资料库及附件的完整快照。 */

import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  copyFile,
  cp,
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { RestoreLine } from '../core/model';
import { t } from '../core/i18n';
import { SNAPSHOT_PREFIX } from '../core/snapshot-retention';
import { inspectSnapshotFiles, settleStagedAssets } from '../data/snapshot-integrity';
import { copySnapshotDatabase, resetRestoredSyncCursors, upgradeStagedSnapshot } from '../data/snapshot-io';
import { readSnapshotSchemaVersion } from './snapshot-schema';
import { verifyBackupPair } from '../data/backup-state';
import { replaceArchiveExtras, type RestoreLocations } from './archive-restore';
import { archiveRoot, type Version } from './archive-store';
import { bindDirectory, readDirectoryIdentity } from './library-identity';
import { pruneArchivedSwap } from './restore-prune';
import { startReplacement } from './restore-journal';
import { setArchiveHead } from '../data/archive-revision';

const attachmentDirectories = ['assets', 'cache'];
const snapshotEntries = [
  'library.sqlite',
  'library.sqlite-wal',
  'library.sqlite-shm',
  'history.sqlite',
  'history.sqlite-wal',
  'history.sqlite-shm',
  ...attachmentDirectories,
];
const stagingPrefix = '.ir-snapshot-';

async function databaseHash(file: string, size = 256 * 1024, check?: () => void): Promise<string> {
  const hash = createHash('sha256');
  const chunk = Buffer.allocUnsafe(Math.min(256 * 1024, Math.max(4096, size)));
  const handle = await open(file, 'r');
  try {
    for (;;) {
      check?.();
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (!bytesRead) break;
      hash.update(chunk.subarray(0, bytesRead));
    }
    return hash.digest('hex');
  } finally {
    await handle.close();
  }
}

/** 拒绝链接和目录逃逸，防止复制时带入库外文件或在恢复后留下外部依赖。 */
async function snapshotEntry(path: string): Promise<boolean> {
  const entry = await lstat(path);
  if (!entry.isFile() && !entry.isDirectory()) throw Error(t('附件路径无效。'));
  return true;
}

/** 文件流始终有界；失败时先等本批句柄释放，再让上层清理暂存目录。 */
async function processBatch<T, R>(
  rows: Iterable<T> | AsyncIterable<T>,
  process: (row: T) => Promise<R>,
  accept?: (result: R) => void,
) {
  const batch: T[] = [];
  async function flush() {
    const results = await Promise.allSettled(batch.map(process));
    batch.length = 0;
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      accept?.(result.value);
    }
  }
  for await (const row of rows) {
    batch.push(row);
    if (batch.length === 8) await flush();
  }
  if (batch.length) await flush();
}

async function* filesToCopy(source: string, target: string): AsyncGenerator<[string, string]> {
  await mkdir(target);
  for await (const child of await opendir(source)) {
    const from = join(source, child.name),
      to = join(target, child.name);
    if (child.isDirectory()) yield* filesToCopy(from, to);
    else if (child.isFile()) yield [from, to];
    else throw Error(t('附件路径无效。'));
  }
}

async function stageAttachments(source: string, target: string, check?: () => void) {
  for (const name of attachmentDirectories) {
    const from = join(source, name);
    if (!existsSync(from)) continue;
    if (!(await lstat(from)).isDirectory()) throw Error(t('附件路径无效。'));
    const rel = relative(await realpath(from), await realpath(target));
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw Error(t('附件路径无效。'));
    await processBatch(filesToCopy(from, join(target, name)), async ([src, dst]) => {
      check?.();
      await copyFile(src, dst);
    });
  }
}

/** 快照数据库必须自包含，不能让未参与摘要的日志覆盖校验过的内容。 */
async function checkDatabaseFiles(library: string) {
  for (const name of ['library.sqlite', 'history.sqlite']) {
    const file = join(library, name);
    if (existsSync(file) && !(await lstat(file)).isFile()) throw Error(t('资料库完整性校验失败。'));
    for (const sidecar of ['-wal', '-journal']) {
      const path = file + sidecar;
      if (existsSync(path) && (await lstat(path)).size > 0) throw Error(t('资料库完整性校验失败。'));
    }
  }
}

async function stagedAsset(root: string, relativePath: string, size: number, optional: boolean) {
  const parts = relativePath.split(/[\\/]/);
  if (parts.some(name => !name || /[<>:"|?*]|[. ]$/.test(name) || [...name].some(char => char.charCodeAt(0) < 32)))
    throw Error(t('附件路径无效。'));
  let path = root;
  try {
    for (const name of parts.slice(0, -1)) {
      path = join(path, name);
      if (!(await lstat(path)).isDirectory()) throw Error(t('附件路径无效。'));
    }
    path = join(path, parts[parts.length - 1]);
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== size) throw Error(t('附件 SHA-256 校验失败。'));
    return path;
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

async function settleCleanup(library: string) {
  const root = join(library, 'assets');
  await settleStagedAssets(
    join(library, 'library.sqlite'),
    async (path, size) => !!(await stagedAsset(root, path, size, true)),
  );
}

async function checkSnapshotFiles(library: string, version: number, check?: () => void): Promise<string> {
  const database = join(library, 'library.sqlite'),
    history = join(library, 'history.sqlite');
  if (version >= 45 && !existsSync(history)) throw Error(t('快照缺少历史日志库文件。'));
  const digest = createHash('sha256');
  const root = join(library, 'assets');
  if (existsSync(root) && !(await lstat(root)).isDirectory()) throw Error(t('附件路径无效。'));
  await processBatch(
    inspectSnapshotFiles(database, history, version),
    async asset => {
      const path = await stagedAsset(root, asset.relativePath, asset.size, !asset.required);
      if (!path) return;
      const hash = await databaseHash(path, asset.size, check);
      if (/^[0-9a-f]{64}$/i.test(asset.id) && hash !== asset.id.toLowerCase())
        throw Error(t('附件 SHA-256 校验失败。'));
      if (!asset.pending) return JSON.stringify([asset.id, asset.size, asset.relativePath, hash]);
    },
    entry => {
      if (entry) digest.update(entry);
    },
  );
  return digest.digest('hex');
}

export async function writeSnapshot(
  libraryDir: string,
  destination: string,
  preparePackage?: (stagedDatabase: string, historySha256?: string) => void,
  check?: () => void,
): Promise<string> {
  const parent = resolve(destination);
  await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, stagingPrefix));
  const library = join(staging, 'library'),
    database = join(library, 'library.sqlite');
  try {
    await mkdir(library);
    const history = join(library, 'history.sqlite');
    // 先暂存附件，稍后的数据库读视图决定哪些内容必须匹配；缺少新文件时拒绝发布。
    await stageAttachments(libraryDir, library, check);
    check?.();
    await copySnapshotDatabase(join(libraryDir, 'library.sqlite'), database, history);
    const historySha256 = existsSync(history) ? await databaseHash(history, undefined, check) : undefined;
    check?.();
    preparePackage?.(database, historySha256);
    const schemaVersion = readSnapshotSchemaVersion(database, true);
    if (schemaVersion >= 45) await settleCleanup(library);
    const now = new Date().toISOString();
    const manifest = {
      app: 'kasaneri',
      snapshotVersion: 1,
      schemaVersion,
      assetsSha256: await checkSnapshotFiles(library, schemaVersion, check),
      librarySha256: await databaseHash(database, undefined, check),
      ...(historySha256 ? { historySha256 } : {}),
      exportedAt: now,
    };
    await writeFile(join(staging, 'manifest.json'), JSON.stringify(manifest, null, 2), 'utf8');
    const base = join(parent, SNAPSHOT_PREFIX + now.replace(/[:.]/g, '-'));
    const result = existsSync(base) ? base + '-' + basename(staging).slice(stagingPrefix.length) : base;
    await rename(staging, result);
    return result;
  } catch (error) {
    if (dirname(staging) === parent && basename(staging).startsWith(stagingPrefix)) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }
}

export async function validateSnapshot(folder: string): Promise<string> {
  return (await inspectSnapshot(folder)).library;
}

async function inspectSnapshot(folder: string) {
  const manifestPath = join(folder, 'manifest.json');
  if (!existsSync(manifestPath)) throw Error(t('没有找到 manifest.json，请选择快照文件夹本身。'));
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (!['kasaneri', 'leafloop', 'IncrementalReading'].includes(manifest?.app)) throw Error(t('不是本程序的快照。'));
  const library = join(folder, 'library'),
    database = join(library, 'library.sqlite');
  if (!existsSync(database)) throw Error(t('快照缺少资料库文件。'));
  await checkDatabaseFiles(library);
  const libraryHash = await databaseHash(database);
  if (manifest.librarySha256 && libraryHash !== manifest.librarySha256)
    throw Error(t('快照校验失败（sha256 不匹配）。'));
  const version = readSnapshotSchemaVersion(database, true);
  const history = join(library, 'history.sqlite');
  if (version >= 45) {
    if (!existsSync(history)) throw Error(t('快照缺少历史日志库文件。'));
    if (typeof manifest.historySha256 !== 'string' || !manifest.historySha256)
      throw Error(t('快照缺少历史日志库校验信息。'));
  }
  const historyHash = existsSync(history) ? await databaseHash(history) : '';
  if (manifest.historySha256) {
    if (!existsSync(history)) throw Error(t('快照缺少历史日志库文件。'));
    if (historyHash !== manifest.historySha256) throw Error(t('快照校验失败（sha256 不匹配）。'));
  }
  if (version >= 45 && !manifest.librarySha256) throw Error(t('快照校验失败（sha256 不匹配）。'));
  if (manifest.format === 'library-backup') verifyBackupPair(database, historyHash, Date.parse(manifest.exportedAt));
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== version)
    throw Error(t('资料库完整性校验失败。'));
  const assetsSha256 = await checkSnapshotFiles(library, version);
  if (manifest.assetsSha256 !== undefined && manifest.assetsSha256 !== assetsSha256)
    throw Error(t('附件 SHA-256 校验失败。'));
  // 使用校验过的实际字节，忽略目录名、导出时间和临时 SQLite 辅助文件。
  const source = createHash('sha256')
    .update(JSON.stringify([libraryHash, historyHash, assetsSha256]))
    .digest('hex');
  return { library, source };
}

// 由桌面恢复入口在同步已停、所有窗口冻结且数据库关闭后调用，不再嵌套快照队列。
export async function saveBeforeRestore(libraryDir: string) {
  const folder = join(dirname(resolve(libraryDir)), 'pre-restore');
  try {
    await mkdir(folder, { recursive: true });
    if ((await lstat(folder)).isSymbolicLink()) throw Error(t('资料库目录重复或相互嵌套。'));
    const saved = await writeSnapshot(libraryDir, folder);
    await validateSnapshot(saved);
    return saved;
  } catch (cause) {
    throw Error(t('无法在「{0}」保存回溯前快照，已停止恢复。请检查磁盘空间和目录权限。', folder), { cause });
  }
}

export async function restoreSnapshot(
  folder: string,
  libraryDir: string,
  closeLibrary: () => Promise<void | Version>,
  distribution?: {
    incoming?: RestoreLine & { force?: true };
    beforeReplace: () => void;
    publish: (prepared: string, live: string, line: RestoreLine) => Promise<void>;
  },
  extras?: RestoreLocations,
  head?: { id: string; revision: string },
  force = distribution?.incoming?.force === true,
): Promise<string> {
  const live = resolve(libraryDir),
    parent = dirname(live);
  const manifest = join(folder, 'manifest.json'),
    source = join(folder, 'library');
  if (!existsSync(manifest)) throw Error(t('没有找到 manifest.json，请选择快照文件夹本身。'));
  const localIdentity = readDirectoryIdentity(live);
  const prefix = '.ir-restore-';
  const stage = await mkdtemp(join(parent, prefix)),
    prepared = join(stage, 'library');
  try {
    await mkdir(prepared);
    await copyFile(manifest, join(stage, 'manifest.json'));
    for (const entry of snapshotEntries) {
      const from = join(source, entry);
      if (existsSync(from)) await cp(from, join(prepared, entry), { recursive: true, filter: snapshotEntry });
    }
    await checkDatabaseFiles(source);
    const checked = await inspectSnapshot(stage);
    const stagedDatabase = join(prepared, 'library.sqlite');
    const upgraded = upgradeStagedSnapshot(stagedDatabase);
    await settleCleanup(prepared);
    if (upgraded) await checkSnapshotFiles(prepared, readSnapshotSchemaVersion(stagedDatabase, true));
    const line = resetRestoredSyncCursors(
      stagedDatabase,
      join(live, 'library.sqlite'),
      checked.source,
      distribution?.incoming,
    );
    await distribution?.publish(prepared, live, line);
    // 旧默认库的身份标记位于换库目录内。只继承本机身份，不从来源快照或分发包导入。
    if (localIdentity) bindDirectory(prepared, localIdentity);
    if (head) setArchiveHead(stagedDatabase, head.id, head.revision);
    const archived = await closeLibrary();
    if (readDirectoryIdentity(live) !== localIdentity) throw Error(t('资料库身份不一致，请检查原目录和副本。'));
    distribution?.beforeReplace();
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const previous = join(parent, `import-backup-${stamp}-${randomUUID().slice(0, 8)}`);
    const journal = startReplacement(live, previous, prepared, extras, force);
    try {
      await rename(live, previous);
    } catch (error) {
      journal.finish();
      throw error;
    }
    try {
      if (extras) {
        const remap = (path: string) =>
          resolve(path).startsWith(live + sep) ? join(prepared, relative(live, path)) : path;
        const target = {
          trash: remap(extras.trash),
          conflicts: remap(extras.conflicts),
          consumeUnpackedTrash: extras.consumeUnpackedTrash,
        };
        await replaceArchiveExtras(folder, target, () => rename(prepared, live), force, journal.key);
      } else await rename(prepared, live);
    } catch (error) {
      try {
        await rename(previous, live);
        journal.finish();
      } catch (rollbackError) {
        throw new Error(t('无法自动恢复原资料库。原资料库保存在 {0}', previous), {
          cause: new AggregateError([error, rollbackError]),
        });
      }
      throw error;
    }
    journal.finish();
    if (archived && typeof archived === 'object' && typeof archived.id === 'string') {
      await pruneArchivedSwap({
        archiveDir: archiveRoot(live),
        versionId: archived.id,
        live,
        previous,
        extras: extras ? { trash: extras.trash, conflicts: extras.conflicts, key: journal.key, force } : undefined,
      }).catch(() => {});
    }
    return previous;
  } finally {
    if (dirname(stage) === parent && basename(stage).startsWith(prefix))
      await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}
