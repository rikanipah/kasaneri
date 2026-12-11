/** 资料库单文件包（.kasaneri）打包、解包、导出与导入为独立新库。 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { t } from '../core/i18n';
import type { LibraryEntry, LibraryRegistry } from '../core/model';
import { createLibraryEntry, resolveLibraryPaths } from './libraries';
import { validateSnapshot, writeSnapshot } from './snapshot';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function collectFiles(root: string, current = root, out: Array<{ rel: string; full: string }> = []) {
  for (const entry of readdirSync(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    const rel = relative(root, full).split(sep).join('/');
    if (entry.isDirectory()) {
      if (rel === 'library/cache') continue;
      collectFiles(root, full, out);
    } else if (entry.isFile()) {
      out.push({ rel, full });
    }
  }
  return out;
}

/** 将目录打包为标准 ZIP 文件（小文件/SQLite 使用 Deflate，已压缩媒体使用 Store）。 */
export async function packDirectoryToZip(sourceDir: string, targetFile: string): Promise<void> {
  const files = collectFiles(sourceDir);
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const { rel, full } of files) {
    const raw = readFileSync(full);
    const nameBuf = Buffer.from(rel, 'utf8');
    const crc = crc32(raw);
    const alreadyCompressed = /\.(?:png|jpe?g|webp|gif|avif|mp3|m4a|ogg|opus|mp4|webm|zip|gz|zst)$/i.test(rel);
    const compressed = alreadyCompressed ? raw : deflateRawSync(raw, { level: 6 });
    const method = alreadyCompressed ? 0 : 8;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  const out = resolve(targetFile);
  await mkdir(dirname(out), { recursive: true });
  const tmp = `${out}.${process.pid}.tmp`;
  await writeFile(tmp, Buffer.concat([...localParts, ...centralParts, eocd]));
  await rename(tmp, out);
}

/** 将标准 ZIP 文件解压到目标目录（防止路径穿越）。 */
export async function unpackZipToDirectory(zipFile: string, targetDir: string): Promise<void> {
  const buf = await readFile(zipFile);
  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw Error(t('资料库文件格式无效。'));
  const entryCount = buf.readUInt16LE(eocdOffset + 10);
  let pos = buf.readUInt32LE(eocdOffset + 16);
  const root = resolve(targetDir);
  await mkdir(root, { recursive: true });

  for (let i = 0; i < entryCount; i++) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw Error(t('资料库文件结构损坏。'));
    }
    const method = buf.readUInt16LE(pos + 10);
    const expectedCrc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);
    const relName = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;

    if (!relName || relName.endsWith('/')) continue;
    const dest = resolve(root, relName);
    if (!dest.startsWith(root + sep) && dest !== root) throw Error(t('资料库文件路径非法。'));

    if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw Error(t('资料库文件数据块损坏。'));
    }
    const lNameLen = buf.readUInt16LE(localOffset + 26);
    const lExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    const data = method === 0 ? comp : method === 8 ? inflateRawSync(comp) : null;
    if (!data) throw Error(t('不支持的压缩方式。'));
    if (crc32(data) !== expectedCrc) throw Error(t('资料库文件校验失败。'));

    await mkdir(dirname(dest), { recursive: true });
    await writeFile(dest, data);
  }
}

export async function exportLibraryPackage(
  libraryDir: string,
  libraryName: string,
  destinationFile: string,
): Promise<string> {
  const stage = await mkdtemp(join(tmpdir(), 'kn-lib-export-'));
  try {
    const snapDir = await writeSnapshot(libraryDir, stage);
    const manifestPath = join(snapDir, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, unknown>;
    manifest.format = 'library-package';
    manifest.libraryName = libraryName;
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    await packDirectoryToZip(snapDir, destinationFile);
    return resolve(destinationFile);
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

export interface ExtractedLibraryPackage {
  rootDir: string;
  libraryDir: string;
  libraryName: string;
  cleanup: () => Promise<void>;
}

export async function extractLibraryPackage(sourcePath: string): Promise<ExtractedLibraryPackage> {
  const full = resolve(sourcePath);
  if (!existsSync(full)) throw Error(t('找不到指定的资料库文件。'));
  const stat = statSync(full);
  if (stat.isDirectory()) {
    const libDir = await validateSnapshot(full);
    const manifest = JSON.parse(await readFile(join(full, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    const libraryName =
      typeof manifest.libraryName === 'string' && manifest.libraryName.trim()
        ? manifest.libraryName.trim()
        : basename(full);
    return {
      rootDir: full,
      libraryDir: libDir,
      libraryName,
      cleanup: async () => {},
    };
  }
  const stage = await mkdtemp(join(tmpdir(), 'kn-lib-import-'));
  try {
    await unpackZipToDirectory(full, stage);
    const libDir = await validateSnapshot(stage);
    const manifest = JSON.parse(await readFile(join(stage, 'manifest.json'), 'utf8')) as Record<string, unknown>;
    const fallbackName = basename(full, extname(full)) || t('导入资料库');
    const libraryName =
      typeof manifest.libraryName === 'string' && manifest.libraryName.trim()
        ? manifest.libraryName.trim()
        : fallbackName;
    return {
      rootDir: stage,
      libraryDir: libDir,
      libraryName,
      cleanup: async () => {
        await rm(stage, { recursive: true, force: true }).catch(() => {});
      },
    };
  } catch (error) {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
}

export async function importLibraryAsNew(
  stateDir: string,
  dataDir: string,
  sourcePath: string,
  customName?: string,
): Promise<{ registry: LibraryRegistry; created: LibraryEntry }> {
  const extracted = await extractLibraryPackage(sourcePath);
  try {
    const targetName = customName?.trim() || extracted.libraryName;
    const { registry, created } = createLibraryEntry(stateDir, dataDir, targetName);
    const { libraryDir } = resolveLibraryPaths(dataDir, created.id);
    mkdirSync(libraryDir, { recursive: true });
    await cp(join(extracted.libraryDir, 'library.sqlite'), join(libraryDir, 'library.sqlite'));
    const histSrc = join(extracted.libraryDir, 'history.sqlite');
    if (existsSync(histSrc)) {
      await cp(histSrc, join(libraryDir, 'history.sqlite'));
    }
    const assetsSrc = join(extracted.libraryDir, 'assets');
    if (existsSync(assetsSrc)) {
      await cp(assetsSrc, join(libraryDir, 'assets'), { recursive: true });
    }
    // 为导入的新库轮换同步操作流标识，避免与来源库共享同一序号空间
    const db = new DatabaseSync(join(libraryDir, 'library.sqlite'));
    try {
      db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('syncOpIndexId',?)").run(
        JSON.stringify(createHash('sha256').update(randomUUID()).digest('hex').slice(0, 16)),
      );
    } catch {
    } finally {
      db.close();
    }
    return { registry, created };
  } finally {
    await extracted.cleanup();
  }
}
