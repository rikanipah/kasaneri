/** 换库提交且回滚日志结束后，按已发布存档逐块核验并回收旧目录中的重复文件，未知文件与硬链接一律保留。 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, open, readdir, readFile, rmdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { archiveRevision } from '../data/archive-revision';
import { versions, type Version } from './archive-store';
import { readDirectoryIdentity } from './library-identity';

const BLOCK = 256 * 1024;
const HASH_ID = /^[a-f0-9]{64}$/;

export interface PruneSwapOptions {
  archiveDir: string;
  versionId: string;
  live: string;
  previous: string;
  extras?: {
    trash?: string;
    conflicts?: string;
    key: string;
    force: boolean;
  };
}

async function isRegularSingleLink(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isFile() && !info.isSymbolicLink() && info.nlink === 1;
  } catch {
    return false;
  }
}

async function isRealDirectory(path: string): Promise<boolean> {
  try {
    const info = await lstat(path);
    return info.isDirectory() && !info.isSymbolicLink();
  } catch {
    return false;
  }
}

/** 逐段确认中间目录均为真实目录，拒绝跟随符号链接或目录联接。 */
async function resolveNoSymlink(root: string, relParts: string[]): Promise<string | null> {
  let current = root;
  if (!(await isRealDirectory(current))) return null;
  for (let i = 0; i < relParts.length - 1; i++) {
    const part = relParts[i];
    if (!part || part === '.' || part === '..') return null;
    current = join(current, part);
    if (!(await isRealDirectory(current))) return null;
  }
  const leaf = relParts.at(-1);
  if (!leaf || leaf === '.' || leaf === '..') return null;
  return join(current, leaf);
}

async function pruneEmptyParents(file: string, stopAt: string): Promise<void> {
  for (let dir = dirname(file); dir !== stopAt && dir !== dirname(dir); dir = dirname(dir)) {
    try {
      await rmdir(dir);
    } catch {
      break;
    }
  }
}

async function verifyArchiveChunks(objects: string, version: Version): Promise<boolean> {
  if (!(await isRealDirectory(objects))) return false;
  const checked = new Set<string>();
  for (const file of version.files) {
    for (const key of file.chunks) {
      if (checked.has(key)) continue;
      if (!HASH_ID.test(key)) return false;
      try {
        const info = await lstat(join(objects, key));
        if (!info.isFile() || info.isSymbolicLink() || info.size > BLOCK) return false;
      } catch {
        return false;
      }
      checked.add(key);
    }
  }
  return true;
}

async function matchesChunks(filePath: string, chunks: string[], objects: string): Promise<boolean> {
  if (!(await isRegularSingleLink(filePath))) return false;
  const handle = await open(filePath, 'r');
  const buffer = Buffer.allocUnsafe(BLOCK);
  try {
    let index = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, BLOCK, null);
      if (!bytesRead) break;
      if (index >= chunks.length) return false;
      const digest = createHash('sha256').update(buffer.subarray(0, bytesRead)).digest('hex');
      if (digest !== chunks[index]) return false;
      if (!existsSync(join(objects, digest))) return false;
      index++;
    }
    return index === chunks.length;
  } finally {
    await handle.close();
  }
}

async function pruneTreeByPrefix(root: string, prefix: string, version: Version, objects: string): Promise<void> {
  if (!(await isRealDirectory(root))) return;
  for (const entry of version.files) {
    if (!entry.path.startsWith(prefix)) continue;
    const rel = entry.path.slice(prefix.length);
    const parts = rel.split('/');
    const candidate = await resolveNoSymlink(root, parts);
    if (!candidate) continue;
    if (await matchesChunks(candidate, entry.chunks, objects)) {
      await unlink(candidate).catch(() => {});
      await pruneEmptyParents(candidate, root);
    }
  }
}

interface RecoveryOfferHeader {
  sharedId: string;
  generation: string;
  size: number;
  parents: (string | null)[];
}

async function readOffer(dir: string): Promise<RecoveryOfferHeader | null> {
  const file = join(dir, 'recovery.json');
  if (!(await isRegularSingleLink(file))) return null;
  try {
    const info = await lstat(file);
    if (info.size > 32768) return null;
    const data = JSON.parse(await readFile(file, 'utf8')) as Partial<RecoveryOfferHeader>;
    if (
      typeof data.sharedId !== 'string' ||
      !HASH_ID.test(String(data.generation)) ||
      !Number.isSafeInteger(data.size) ||
      !Array.isArray(data.parents)
    )
      return null;
    return data as RecoveryOfferHeader;
  } catch {
    return null;
  }
}

async function pruneSupersededRecovery(live: string, previous: string): Promise<void> {
  const active = await readOffer(live);
  const old = await readOffer(previous);
  if (!active || !old || active.sharedId !== old.sharedId) return;
  if (active.generation !== old.generation && !active.parents.includes(old.generation)) return;
  const zip = join(previous, 'recovery.zip');
  if (await isRegularSingleLink(zip)) {
    const info = await lstat(zip);
    if (info.size === old.size) await unlink(zip).catch(() => {});
  }
  await unlink(join(previous, 'recovery.json')).catch(() => {});
}

async function pruneArchivedDatabases(previous: string, version: Version): Promise<void> {
  const state = archiveRevision(previous);
  if (!state || !version.revision) return;
  if (state.revision !== version.revision) return;
  if (state.head?.id !== version.id || state.head?.revision !== version.revision) return;
  const archivedPaths = new Set(version.files.map(file => file.path));
  if (!archivedPaths.has('library/library.sqlite')) return;
  const hasHistory = existsSync(join(previous, 'history.sqlite'));
  if (hasHistory && !archivedPaths.has('library/history.sqlite')) return;
  const targets = [
    'library.sqlite',
    'library.sqlite-wal',
    'library.sqlite-shm',
    'library.sqlite-journal',
    'history.sqlite',
    'history.sqlite-wal',
    'history.sqlite-shm',
    'history.sqlite-journal',
    'fts.sqlite',
    'fts.sqlite-wal',
    'fts.sqlite-shm',
    'fts.sqlite-journal',
  ];
  for (const name of targets) {
    const file = join(previous, name);
    if (await isRegularSingleLink(file)) await unlink(file).catch(() => {});
  }
}

async function removeIfEmptyOrIdentityOnly(previous: string, live: string): Promise<void> {
  if (!(await isRealDirectory(previous))) return;
  const remaining = await readdir(previous);
  if (remaining.length === 1 && remaining[0] === '.kasaneri-identity.json') {
    const liveId = readDirectoryIdentity(live);
    const oldId = readDirectoryIdentity(previous);
    const marker = join(previous, '.kasaneri-identity.json');
    if (liveId && oldId === liveId && (await isRegularSingleLink(marker))) {
      await unlink(marker).catch(() => {});
    }
  }
  const after = await readdir(previous);
  if (after.length === 0) await rmdir(previous).catch(() => {});
}

export async function pruneArchivedSwap(options: PruneSwapOptions): Promise<void> {
  const { archiveDir, versionId, live, previous, extras } = options;
  const rows = await versions(archiveDir);
  const version = rows.find(row => row.id === versionId);
  if (!version) return;
  const objects = join(archiveDir, 'objects');
  if (!(await verifyArchiveChunks(objects, version))) return;

  if (await isRealDirectory(previous)) {
    await pruneTreeByPrefix(previous, 'library/', version, objects);
    await pruneArchivedDatabases(previous, version);
    await pruneSupersededRecovery(live, previous);
    await removeIfEmptyOrIdentityOnly(previous, live);
  }

  if (extras) {
    if (!extras.force && extras.trash) {
      const oldTrash = join(extras.trash, '.kn-previous-' + extras.key);
      if (await isRealDirectory(oldTrash)) {
        await pruneTreeByPrefix(oldTrash, 'trash/assets/', version, objects);
        if ((await readdir(oldTrash)).length === 0) await rmdir(oldTrash).catch(() => {});
      }
    }
    if (extras.conflicts) {
      const oldConflicts = join(dirname(extras.conflicts), '.kn-previous-' + extras.key);
      if (await isRealDirectory(oldConflicts)) {
        await pruneTreeByPrefix(oldConflicts, 'sync/conflicts/', version, objects);
        if ((await readdir(oldConflicts)).length === 0) await rmdir(oldConflicts).catch(() => {});
      }
    }
  }
}
