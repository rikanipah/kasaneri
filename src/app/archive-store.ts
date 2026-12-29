/** 按内容复用不可变分块。最后发布版本清单，删除时只回收不再被任何保留版本引用的块。 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, lstat, open, opendir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { defaultArchiveDayStart } from '../core/setting-access';
import { t } from '../core/i18n';
import { callRustDomain, getRustCore } from '../core/rust-core';

const day = 86400000;
const reasons = ['manual', 'daily', 'restore', 'upgrade', 'force'] as const;
export type Reason = (typeof reasons)[number];
type Entry = { path: string; chunks: string[] };
export type Version = {
  id: string;
  parent: string | null;
  reason: Reason;
  at: number;
  paused: number;
  revision: string;
  extras?: boolean;
  files: Entry[];
};
const hash = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');
const valid = /^[a-f0-9]{64}$/;
const identifier = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const block = 256 * 1024;
const fail = (): never => {
  throw Error(t('资料库完整性校验失败。'));
};

export function archiveRoot(library: string) {
  return join(dirname(library), basename(library) === 'library' ? 'archives' : '.kn-archives-' + basename(library));
}

async function directory(dir: string) {
  if (!existsSync(dir)) await mkdir(dir);
  if (!(await lstat(dir)).isDirectory()) fail();
}
async function read(dir: string, key: string) {
  const file = join(dir, key);
  const stat = await lstat(file);
  if (!valid.test(key) || !stat.isFile() || stat.size > block) fail();
  const data = await readFile(file);
  if (hash(data) !== key) fail();
  return data;
}
async function publish(dir: string, name: string, data: Buffer | string) {
  const tmp = join(dir, '.pending-' + randomUUID());
  try {
    await writeFile(tmp, data, { flag: 'wx' });
    await rename(tmp, join(dir, name));
  } finally {
    await rm(tmp, { force: true });
  }
}
async function* walk(root: string, prefix = ''): AsyncGenerator<string> {
  for await (const file of await opendir(join(root, prefix))) {
    const path = prefix + file.name;
    if (file.isDirectory()) yield* walk(root, path + '/');
    else if (file.isFile()) yield path;
    else fail();
  }
}
function check(v: Version) {
  if (
    !identifier.test(v.id) ||
    !reasons.includes(v.reason) ||
    !Number.isSafeInteger(v.at) ||
    v.at <= 0 ||
    !Number.isSafeInteger(v.paused) ||
    v.paused < 0 ||
    !Number.isFinite(new Date(v.at + v.paused).getTime()) ||
    (v.parent !== null && !identifier.test(v.parent)) ||
    typeof v.revision !== 'string' ||
    !Array.isArray(v.files)
  )
    fail();
  const seen = new Set<string>();
  for (const file of v.files) {
    if (
      typeof file.path !== 'string' ||
      seen.has(file.path.toLowerCase()) ||
      !/^(manifest\.json|library\/(library\.sqlite|history\.sqlite|(?:assets|cache)\/.+)|(?:trash\/assets|sync\/conflicts)\/.+)$/.test(
        file.path,
      ) ||
      file.path.split('/').some(part => !part || /[\\:*?"<>|\x00-\x1f]|[. ]$/.test(part)) ||
      !Array.isArray(file.chunks) ||
      file.chunks.some(key => typeof key !== 'string' || !valid.test(key))
    )
      fail();
    seen.add(file.path.toLowerCase());
  }
  if (!seen.has('manifest.json') || !seen.has('library/library.sqlite')) fail();
}

export async function versions(dir: string) {
  const rows: Version[] = [];
  if (!existsSync(dir)) return rows;
  await directory(dir);
  for await (const item of await opendir(dir)) {
    if (!item.name.endsWith('.json')) continue;
    if (!item.isFile()) fail();
    const raw = await readFile(join(dir, item.name), 'utf8');
    const v: Version = JSON.parse(raw);
    check(v);
    if (item.name !== v.id + '-' + hash(raw) + '.json') fail();
    rows.push(v);
  }
  return rows.sort((a, b) => b.at - a.at || a.id.localeCompare(b.id));
}
function name(v: Version) {
  return v.id + '-' + hash(JSON.stringify(v)) + '.json';
}

export async function storeVersion(
  dir: string,
  folder: string,
  reason: Reason,
  revision: string,
  at: number,
  extras = false,
  head?: string,
) {
  await directory(dir);
  const objects = join(dir, 'objects');
  await directory(objects);
  const prior = await versions(dir);
  const v: Version = {
    id: randomUUID(),
    reason,
    at,
    revision,
    extras,
    paused: 0,
    parent: prior.find(row => row.id === head)?.id ?? prior[0]?.id ?? null,
    files: [],
  };
  const added = new Set<string>();
  try {
    await storeFiles(folder, objects, added, v);
    check(v);
    await publish(dir, name(v), JSON.stringify(v));
    return v;
  } catch (error) {
    // 清单可能已改名成功。无法重读清单时保留数据，始终向调用者报告原始失败。
    await discardUnpublished(dir, objects, added).catch(() => {});
    throw error;
  }
}

async function discardUnpublished(dir: string, objects: string, added: Set<string>) {
  if (!added.size) return;
  const live = referenced(await versions(dir));
  if (!(await lstat(objects)).isDirectory()) return;
  for (const key of added) {
    if (live.has(key)) continue;
    try {
      await read(objects, key);
      await rm(join(objects, key));
    } catch {
      // 单个对象被替换、损坏或占用时不动它，继续核对其余对象。
    }
  }
}

async function storeFiles(folder: string, objects: string, added: Set<string>, v: Version) {
  const buffer = Buffer.allocUnsafe(block);
  for await (const path of walk(folder)) {
    const file = await open(join(folder, path), 'r');
    const chunks: string[] = [];
    try {
      for (;;) {
        const { bytesRead } = await file.read(buffer, 0, block, null);
        if (!bytesRead) break;
        const data = buffer.subarray(0, bytesRead);
        const key = hash(data);
        if (existsSync(join(objects, key))) await read(objects, key);
        else {
          await publish(objects, key, data);
          added.add(key);
        }
        chunks.push(key);
      }
    } finally {
      await file.close();
    }
    v.files.push({ path, chunks });
  }
}

type Policy = number | { start: number; days: number; count: number };
export async function materialize(dir: string, id: string, empty: string, start: Policy) {
  const v = retained(await versions(dir), Date.now(), start).find(row => row.id === id) ?? fail();
  const objects = join(dir, 'objects');
  await directory(objects);
  for (const entry of v.files) {
    const file = join(empty, entry.path);
    await mkdir(dirname(file), { recursive: true });
    const handle = await open(file, 'wx');
    try {
      for (const key of entry.chunks) await handle.writeFile(await read(objects, key));
    } finally {
      await handle.close();
    }
  }
  return v;
}

function archiveDayKey(at: number, start: number) {
  return String(Math.floor((at - start * 60_000) / 86_400_000));
}

let retentionOp: boolean | undefined;

function rustRetainedIndices(rows: Version[], now: number, policy: { start: number; days: number; count: number }) {
  if (!getRustCore() || retentionOp === false) return null;
  const input = rows.map(v => ({
    reason: v.reason,
    at: v.at,
    paused: v.paused,
    ...(v.reason === 'daily' ? { dayKey: archiveDayKey(v.at, policy.start) } : {}),
  }));
  try {
    const result = callRustDomain<{ keep: number[] }>('planArchiveRetention', { now, policy, rows: input });
    retentionOp = true;
    if (!Array.isArray(result.keep)) throw Error(t('资料库完整性校验失败。'));
    return result.keep;
  } catch (error) {
    // 共享 op 尚未登记时回退旧实现；其他校验错误照常抛出。
    if (retentionOp === undefined && String(error).includes('未知纯领域操作')) {
      retentionOp = false;
      return null;
    }
    throw error;
  }
}

export function retained(rows: Version[], now: number, start: Policy = defaultArchiveDayStart) {
  const policy = typeof start === 'number' ? { start, days: 7, count: 3 } : start;
  const keep = rustRetainedIndices(rows, now, policy);
  if (keep) {
    const kept = new Set(keep);
    return rows.filter((_, index) => kept.has(index));
  }
  const days = new Set<string>();
  // versions 按时间降序返回，操作前的三类存档共享保底份数。
  let protectedCount = 0;
  return rows.filter(v => {
    if (v.reason === 'manual') return true;
    if (v.reason !== 'daily' && ++protectedCount <= policy.count) return true;
    const age = now - v.at - v.paused;
    if (age > policy.days * day) return false;
    if (v.reason !== 'daily' || age <= day) return true;
    const date = archiveDayKey(v.at, policy.start);
    if (days.has(date)) return false;
    days.add(date);
    return true;
  });
}
function referenced(rows: Version[]) {
  const keys = new Set<string>();
  for (const v of rows) for (const file of v.files) for (const key of file.chunks) keys.add(key);
  return keys;
}
export async function prune(dir: string, now: number, remove?: string, start: Policy = defaultArchiveDayStart) {
  const rows = await versions(dir);
  if (remove !== undefined && !rows.some(v => v.id === remove && v.reason === 'manual')) fail();
  const keep = retained(rows, now, start).filter(v => v.id !== remove);
  if (rows.length === keep.length) return keep;
  const live = referenced(keep);
  for (const v of rows) if (!keep.includes(v)) await rm(join(dir, name(v)));
  const objects = join(dir, 'objects');
  await directory(objects);
  for (const key of referenced(rows)) if (!live.has(key)) await rm(join(objects, key), { force: true });
  return keep;
}

export async function transferVersions(
  from: string,
  to?: string,
  paused = 0,
  expected?: string,
  asOf?: number,
  start: Policy = defaultArchiveDayStart,
) {
  const versionsFound = await versions(from);
  const rows = asOf === undefined ? versionsFound : retained(versionsFound, asOf, start);
  const digest = hash(JSON.stringify(rows));
  if (expected !== undefined && digest !== expected) fail();
  if (rows.length) {
    const objects = join(from, 'objects');
    if (!(await lstat(objects)).isDirectory()) fail();
    if (to) {
      await directory(to);
      await directory(join(to, 'objects'));
    }
    for (const key of referenced(rows)) {
      const data = await read(objects, key);
      if (to) await publish(join(to, 'objects'), key, data);
    }
    if (to)
      for (const row of rows) {
        const v = { ...row, paused: row.paused + paused };
        check(v);
        await publish(to, name(v), JSON.stringify(v));
      }
  }
  return digest;
}
