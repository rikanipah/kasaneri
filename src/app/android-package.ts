/** 安卓手动导出包只在独立暂存目录中解开，工作目录中的同后缀文件没有附件原件。 */
import { createHash } from 'node:crypto';
import { openSync, closeSync, readSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { t } from '../core/i18n';
import { importAndroidData } from '../data/transfer';
import { transferVersions } from './archive-store';
import { openLibraryV48 } from './open-library-v48';
import { libraryLabel } from './library-identity';
import { unpackZipToDirectoryStream } from './zip-stream';

// 真实大资料库的 snapshot/reviews JSON 已超过 16 MiB，整库包单条上限放宽到 256 MiB（与安卓导出侧一致）。
const PAYLOAD_LIMIT = 256n * 1024n * 1024n;

function damaged(): never {
  throw Error(t('安卓备份损坏或含暂不支持的数据，未导入。'));
}

async function payload(path: string, expected?: unknown): Promise<unknown> {
  const data = await readFile(path);
  if (expected !== undefined && createHash('sha256').update(data).digest('hex') !== expected) damaged();
  return parsePayload(new TextDecoder('utf8', { fatal: true }).decode(data));
}

function parsePayload(source: string): unknown {
  return JSON.parse(source, (key, value: unknown) => {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) damaged();
    return value;
  });
}

// reviews.json 是对象数组。按字节分隔顶层对象，UTF-8 及完整 JSON 语法仍由标准库校验。
// 生成器在导入事务内消费到结尾，末块损坏或摘要不符会回滚整个暂存库。
function* reviewRows(path: string, expected: unknown): Generator<unknown> {
  const hash = createHash('sha256');
  const decoder = new TextDecoder('utf8', { fatal: true, ignoreBOM: true });
  const buffer = Buffer.allocUnsafe(64 * 1024);
  const fd = openSync(path, 'r');
  let phase: 'start' | 'first' | 'next' | 'comma' | 'end' = 'start';
  let depth = 0, quoted = false, escaped = false;
  let parts: Buffer[] = [];
  try {
    for (;;) {
      const size = readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      hash.update(buffer.subarray(0, size));
      let begin = 0;
      for (let i = 0; i < size; i++) {
        const c = buffer[i];
        if (!depth) {
          if (c === 32 || c === 9 || c === 10 || c === 13) continue;
          if (phase === 'start' && c === 91) phase = 'first';
          else if ((phase === 'first' || phase === 'comma') && c === 93) phase = 'end';
          else if (phase === 'comma' && c === 44) phase = 'next';
          else if ((phase === 'first' || phase === 'next') && c === 123) {
            begin = i;
            depth = 1;
          } else damaged();
        } else if (quoted) {
          if (escaped) escaped = false;
          else if (c === 92) escaped = true;
          else if (c === 34) quoted = false;
        } else if (c === 34) quoted = true;
        else if (c === 123) depth++;
        else if (c === 125 && --depth === 0) {
          const last = buffer.subarray(begin, i + 1);
          const bytes = parts.length ? Buffer.concat([...parts, last]) : last;
          parts = [];
          phase = 'comma';
          yield parsePayload(decoder.decode(bytes));
        }
      }
      if (depth) parts.push(Buffer.from(buffer.subarray(begin, size)));
    }
    if (depth || phase !== 'end' || hash.digest('hex') !== expected) damaged();
  } finally {
    closeSync(fd);
  }
}

export async function extractAndroid(path: string, root: string) {
  const source = await open(path, 'r');
  try {
    const first = Buffer.alloc(1);
    await source.read(first, 0, 1, 0);
    if (first[0] === 123) throw Error(t('这是安卓工作目录文件。请在安卓资料库管理中导出含附件的备份，再导入。'));
  } finally {
    await source.close();
  }
  const entries = new Set<string>();
  const assets = new Set<string>();
  let archiveEntries = 0;
  let archiveBytes = 0n;
  await unpackZipToDirectoryStream(path, root, (name, size) => {
    if (entries.has(name)) damaged();
    entries.add(name);
    if (/^assets\/[a-f0-9]{64}$/.test(name)) {
      if (size > 200n * 1024n * 1024n) damaged();
      assets.add(name.slice(7));
    } else if (/^archives\/objects\/[a-f0-9]{64}$/.test(name)) {
      if (size < 1n || size > 262144n) damaged();
      archiveEntries++;
    } else if (/^archives\/[0-9a-f-]{36}-[a-f0-9]{64}\.json$/.test(name)) {
      archiveBytes += size;
      if (size < 1n || archiveBytes > 16n * 1024n * 1024n) damaged();
      archiveEntries++;
    } else if (
      !['manifest.json', 'snapshot.json', 'reviews.json', 'file-history.json'].includes(name) ||
      size < 1n ||
      size > (name === 'manifest.json' ? 65536n : PAYLOAD_LIMIT)
    )
      damaged();
  });
  const hasHistory = entries.has('file-history.json');
  if (entries.size !== archiveEntries + assets.size + (hasHistory ? 4 : 3)) damaged();
  try {
    const meta = (await payload(join(root, 'manifest.json'))) as {
      format?: string;
      name?: string;
      snapshot?: string;
      reviews?: string;
      fileHistory?: string;
      archiveHash?: string;
      archiveAt?: number;
    };
    if (meta?.format !== 'kn-android-2' || !meta.snapshot || !meta.reviews) damaged();
    if (hasHistory !== (meta.fileHistory !== undefined)) damaged();
    if (archiveEntries) {
      if (
        !archiveBytes ||
        typeof meta.archiveHash !== 'string' ||
        typeof meta.archiveAt !== 'number' ||
        !Number.isSafeInteger(meta.archiveAt) ||
        meta.archiveAt <= 0 ||
        meta.archiveAt > 8640000000000000
      )
        damaged();
      await transferVersions(join(root, 'archives'), undefined, 0, meta.archiveHash);
    } else if (meta.archiveHash !== undefined || meta.archiveAt !== undefined) damaged();
    const history = hasHistory ? await payload(join(root, 'file-history.json'), meta.fileHistory) : undefined;
    const name = libraryLabel(meta.name) ?? damaged();
    const snapshot = await payload(join(root, 'snapshot.json'), meta.snapshot);
    const reviews = reviewRows(join(root, 'reviews.json'), meta.reviews);
    const { repository } = await openLibraryV48(join(root, 'library'), join(root, 'upgrade'));
    try {
      importAndroidData(repository, snapshot, reviews, join(root, 'assets'), assets, history);
    } finally {
      repository.close();
    }
    return { libraryName: name, archiveHash: meta.archiveHash, archiveTime: meta.archiveAt };
  } catch (cause) {
    throw Error(t('安卓备份损坏或含暂不支持的数据，未导入。'), { cause });
  }
}
