/** 流式 ZIP/ZIP64 打包与解包，避免整文件常驻内存并突破 65,535 条目与 4 GiB 限制。 */
import { type BigIntStats, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Writable } from 'node:stream';
import { createDeflateRaw, createInflateRaw } from 'node:zlib';
import { zipEntries } from './zip-directory';
import { t } from '../core/i18n';

const CHUNK_SIZE = 65536;
const ZIP32_MAX_SIZE = 0xffffffffn;
const ZIP32_SAFE_LOCAL = 0xfff00000n;
const ZIP32_MAX_ENTRIES = 0xffffn;
const ALREADY_COMPRESSED = /\.(?:png|jpe?g|webp|gif|avif|pdf|mp3|m4a|ogg|opus|mp4|webm|zip|gz|zst)$/i;

export type ZipProgress = { doneBytes: number; totalBytes: number; doneFiles: number; totalFiles: number };

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function updateCrc32(crc: number, data: Uint8Array): number {
  let c = crc;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]!) & 0xff]! ^ (c >>> 8);
  return c;
}

function finishCrc32(crc: number): number {
  return (crc ^ 0xffffffff) >>> 0;
}

function waitDrain(stream: Writable): Promise<void> {
  return new Promise<void>((res, rej) => {
    const onDrain = () => {
      stream.off('error', onErr);
      res();
    };
    const onErr = (err: Error) => {
      stream.off('drain', onDrain);
      rej(err);
    };
    stream.once('drain', onDrain);
    stream.once('error', onErr);
  });
}

async function writeFull(handle: FileHandle, buf: Buffer, pos?: number): Promise<void> {
  let offset = 0;
  let cursor = pos;
  while (offset < buf.length) {
    const { bytesWritten } = await handle.write(buf, offset, buf.length - offset, cursor);
    if (bytesWritten <= 0) throw Error(t('资料库文件结构损坏。'));
    offset += bytesWritten;
    if (cursor !== undefined) cursor += bytesWritten;
  }
}

async function* walkFiles(root: string, current = root): AsyncGenerator<{ rel: string; full: string }> {
  for (const entry of await readdir(current, { withFileTypes: true })) {
    const full = join(current, entry.name);
    const rel = relative(root, full).split(sep).join('/');
    if (entry.isDirectory()) {
      if (rel !== 'library/cache') yield* walkFiles(root, full);
    } else if (entry.isFile()) {
      yield { rel, full };
    }
  }
}

async function streamFileData(
  sourcePath: string,
  target: FileHandle,
  startPos: bigint,
  compress: boolean,
  onChunk?: (bytes: number) => void,
): Promise<{ crc: number; compSize: bigint; uncompSize: bigint }> {
  let crc = 0xffffffff;
  let uncompSize = 0n;
  let compSize = 0n;
  let writePos = Number(startPos);
  const input = createReadStream(sourcePath, { highWaterMark: CHUNK_SIZE });

  if (!compress) {
    for await (const raw of input) {
      const chunk = raw as Buffer;
      crc = updateCrc32(crc, chunk);
      uncompSize += BigInt(chunk.length);
      await writeFull(target, chunk, writePos);
      writePos += chunk.length;
      compSize += BigInt(chunk.length);
      onChunk?.(chunk.length);
    }
    return { crc: finishCrc32(crc), compSize, uncompSize };
  }

  const deflate = createDeflateRaw({ level: 6 });
  let inputError: unknown = null;
  const feed = (async () => {
    try {
      for await (const raw of input) {
        const chunk = raw as Buffer;
        crc = updateCrc32(crc, chunk);
        uncompSize += BigInt(chunk.length);
        onChunk?.(chunk.length);
        if (!deflate.write(chunk)) await waitDrain(deflate);
      }
      deflate.end();
    } catch (err) {
      inputError = err;
      deflate.destroy(err instanceof Error ? err : new Error(String(err)));
    }
  })();

  for await (const raw of deflate) {
    const chunk = raw as Buffer;
    await writeFull(target, chunk, writePos);
    writePos += chunk.length;
    compSize += BigInt(chunk.length);
  }
  await feed;
  if (inputError) throw inputError;
  return { crc: finishCrc32(crc), compSize, uncompSize };
}

function buildLocalHeader(
  nameBuf: Buffer,
  method: number,
  crc: number,
  compSize: bigint,
  uncompSize: bigint,
  useZip64: boolean,
): Buffer {
  const extraLen = useZip64 ? 20 : 0;
  const header = Buffer.alloc(30 + nameBuf.length + extraLen);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(useZip64 ? 45 : 20, 4);
  header.writeUInt16LE(0x0800, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt32LE(crc, 14);
  header.writeUInt32LE(useZip64 ? 0xffffffff : Number(compSize), 18);
  header.writeUInt32LE(useZip64 ? 0xffffffff : Number(uncompSize), 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(extraLen, 28);
  nameBuf.copy(header, 30);
  if (useZip64) {
    const off = 30 + nameBuf.length;
    header.writeUInt16LE(0x0001, off);
    header.writeUInt16LE(16, off + 2);
    header.writeBigUInt64LE(uncompSize, off + 4);
    header.writeBigUInt64LE(compSize, off + 12);
  }
  return header;
}

function buildCentralHeader(
  nameBuf: Buffer,
  method: number,
  crc: number,
  compSize: bigint,
  uncompSize: bigint,
  localOffset: bigint,
  forceZip64: boolean,
): Buffer {
  const zUncomp = forceZip64 || uncompSize >= ZIP32_MAX_SIZE;
  const zComp = forceZip64 || compSize >= ZIP32_MAX_SIZE;
  const zOff = forceZip64 || localOffset >= ZIP32_MAX_SIZE;
  const fields: bigint[] = [];
  if (zUncomp) fields.push(uncompSize);
  if (zComp) fields.push(compSize);
  if (zOff) fields.push(localOffset);
  const extraLen = fields.length ? 4 + fields.length * 8 : 0;
  const version = fields.length ? 45 : 20;

  const central = Buffer.alloc(46 + nameBuf.length + extraLen);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(version, 4);
  central.writeUInt16LE(version, 6);
  central.writeUInt16LE(0x0800, 8);
  central.writeUInt16LE(method, 10);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(zComp ? 0xffffffff : Number(compSize), 20);
  central.writeUInt32LE(zUncomp ? 0xffffffff : Number(uncompSize), 24);
  central.writeUInt16LE(nameBuf.length, 28);
  central.writeUInt16LE(extraLen, 30);
  central.writeUInt32LE(zOff ? 0xffffffff : Number(localOffset), 42);
  nameBuf.copy(central, 46);
  if (fields.length) {
    let off = 46 + nameBuf.length;
    central.writeUInt16LE(0x0001, off);
    central.writeUInt16LE(fields.length * 8, off + 2);
    off += 4;
    for (const value of fields) {
      central.writeBigUInt64LE(value, off);
      off += 8;
    }
  }
  return central;
}

export async function packDirectoryToZipStream(
  sourceDir: string,
  targetFile: string,
  options?: {
    forceZip64?: boolean;
    beforePublish?: (file: BigIntStats) => Promise<void>;
    onProgress?: (progress: ZipProgress) => void;
  },
): Promise<void> {
  const out = resolve(targetFile);
  await mkdir(dirname(out), { recursive: true });
  const stamp = `${process.pid}.${Date.now()}`;
  const tmp = `${out}.${stamp}.tmp`;
  const cdTmp = `${out}.${stamp}.cd.tmp`;
  const forceZip64 = Boolean(options?.forceZip64);
  const onProgress = options?.onProgress;

  let outHandle: FileHandle | null = null;
  let cdHandle: FileHandle | null = null;
  try {
    const files: Array<{ rel: string; full: string; size: bigint }> = [];
    let totalBytes = 0;
    for await (const item of walkFiles(sourceDir)) {
      const size = BigInt((await stat(item.full)).size);
      files.push({ ...item, size });
      totalBytes += Number(size);
    }
    const totalFiles = files.length;
    let doneBytes = 0;
    let doneFiles = 0;
    let lastEmit = 0;
    const emit = (force = false) => {
      if (!onProgress) return;
      const now = Date.now();
      if (force || now - lastEmit >= 80) {
        lastEmit = now;
        onProgress({ doneBytes, totalBytes, doneFiles, totalFiles });
      }
    };
    emit(true);

    outHandle = await open(tmp, 'w+');
    cdHandle = await open(cdTmp, 'w+');
    let offset = 0n;
    let cdSize = 0n;
    let entryCount = 0n;

    for (const { rel, full, size: declaredSize } of files) {
      const nameBuf = Buffer.from(rel, 'utf8');
      const alreadyCompressed = ALREADY_COMPRESSED.test(rel);
      const method = alreadyCompressed ? 0 : 8;
      const useZip64Local = forceZip64 || declaredSize >= ZIP32_SAFE_LOCAL;
      const localOffset = offset;

      const placeholder = buildLocalHeader(nameBuf, method, 0, 0n, declaredSize, useZip64Local);
      await writeFull(outHandle, placeholder, Number(localOffset));
      const dataStart = localOffset + BigInt(placeholder.length);
      const { crc, compSize, uncompSize } = await streamFileData(
        full,
        outHandle,
        dataStart,
        !alreadyCompressed,
        bytes => {
          doneBytes += bytes;
          emit(false);
        },
      );
      await writeFull(
        outHandle,
        buildLocalHeader(nameBuf, method, crc, compSize, uncompSize, useZip64Local),
        Number(localOffset),
      );
      offset = dataStart + compSize;

      const central = buildCentralHeader(nameBuf, method, crc, compSize, uncompSize, localOffset, forceZip64);
      await writeFull(cdHandle, central, Number(cdSize));
      cdSize += BigInt(central.length);
      entryCount++;
      doneFiles++;
      emit(doneFiles === totalFiles);
    }

    const cdOffset = offset;
    const copyBuf = Buffer.allocUnsafe(CHUNK_SIZE);
    let cdReadPos = 0n;
    let outWritePos = Number(cdOffset);
    while (cdReadPos < cdSize) {
      const toRead = Number(cdSize - cdReadPos < BigInt(CHUNK_SIZE) ? cdSize - cdReadPos : BigInt(CHUNK_SIZE));
      const { bytesRead } = await cdHandle.read(copyBuf, 0, toRead, Number(cdReadPos));
      if (bytesRead <= 0) throw Error(t('资料库文件结构损坏。'));
      await writeFull(outHandle, copyBuf.subarray(0, bytesRead), outWritePos);
      cdReadPos += BigInt(bytesRead);
      outWritePos += bytesRead;
    }
    offset = cdOffset + cdSize;

    if (forceZip64 || entryCount >= ZIP32_MAX_ENTRIES || cdSize >= ZIP32_MAX_SIZE || cdOffset >= ZIP32_MAX_SIZE) {
      const zip64EocdOffset = offset;
      const z64 = Buffer.alloc(56);
      z64.writeUInt32LE(0x06064b50, 0);
      z64.writeBigUInt64LE(44n, 4);
      z64.writeUInt16LE(45, 12);
      z64.writeUInt16LE(45, 14);
      z64.writeBigUInt64LE(entryCount, 24);
      z64.writeBigUInt64LE(entryCount, 32);
      z64.writeBigUInt64LE(cdSize, 40);
      z64.writeBigUInt64LE(cdOffset, 48);
      await writeFull(outHandle, z64, Number(offset));
      offset += 56n;

      const locator = Buffer.alloc(20);
      locator.writeUInt32LE(0x07064b50, 0);
      locator.writeBigUInt64LE(zip64EocdOffset, 8);
      locator.writeUInt32LE(1, 16);
      await writeFull(outHandle, locator, Number(offset));
      offset += 20n;
    }

    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entryCount >= ZIP32_MAX_ENTRIES || forceZip64 ? 0xffff : Number(entryCount), 8);
    eocd.writeUInt16LE(entryCount >= ZIP32_MAX_ENTRIES || forceZip64 ? 0xffff : Number(entryCount), 10);
    eocd.writeUInt32LE(cdSize >= ZIP32_MAX_SIZE || forceZip64 ? 0xffffffff : Number(cdSize), 12);
    eocd.writeUInt32LE(cdOffset >= ZIP32_MAX_SIZE || forceZip64 ? 0xffffffff : Number(cdOffset), 16);
    await writeFull(outHandle, eocd, Number(offset));

    await cdHandle.close();
    cdHandle = null;
    const identity = options?.beforePublish && (await outHandle.stat({ bigint: true }));
    await outHandle.close();
    outHandle = null;
    await rm(cdTmp, { force: true });
    if (options?.beforePublish && identity) {
      const file = await lstat(tmp, { bigint: true });
      if (!file.isFile() || identity.dev !== file.dev || identity.ino !== file.ino || identity.size !== file.size)
        throw Error(t('剪切导出期间资料已变化或附件不完整，原卡片未删除。请核对源库和目标。'));
      await options.beforePublish(file);
    }
    await rename(tmp, out);
  } catch (err) {
    if (cdHandle) await cdHandle.close().catch(() => {});
    if (outHandle) await outHandle.close().catch(() => {});
    await rm(cdTmp, { force: true }).catch(() => {});
    await rm(tmp, { force: true }).catch(() => {});
    throw err;
  }
}

async function extractEntryStream(
  zipHandle: FileHandle,
  dataStart: bigint,
  compSize: bigint,
  uncompSize: bigint,
  method: number,
  expectedCrc: number,
  destPath: string,
): Promise<void> {
  if (method !== 0 && method !== 8) throw Error(t('不支持的压缩方式。'));
  await mkdir(dirname(destPath), { recursive: true });
  const out = createWriteStream(destPath, { highWaterMark: CHUNK_SIZE });
  let crc = 0xffffffff;
  let written = 0n;

  const writeChunk = async (chunk: Buffer) => {
    crc = updateCrc32(crc, chunk);
    written += BigInt(chunk.length);
    if (written > uncompSize) throw Error(t('资料库文件校验失败。'));
    if (!out.write(chunk)) await waitDrain(out);
  };

  try {
    if (method === 0) {
      const buf = Buffer.allocUnsafe(CHUNK_SIZE);
      let remaining = compSize;
      let cursor = Number(dataStart);
      while (remaining > 0n) {
        const toRead = Number(remaining < BigInt(CHUNK_SIZE) ? remaining : BigInt(CHUNK_SIZE));
        const { bytesRead } = await zipHandle.read(buf, 0, toRead, cursor);
        if (bytesRead <= 0) throw Error(t('资料库文件数据块损坏。'));
        cursor += bytesRead;
        remaining -= BigInt(bytesRead);
        await writeChunk(buf.subarray(0, bytesRead));
      }
    } else {
      const inflate = createInflateRaw();
      let feedError: unknown = null;
      const feed = (async () => {
        try {
          let remaining = compSize;
          let cursor = Number(dataStart);
          while (remaining > 0n) {
            const toRead = Number(remaining < BigInt(CHUNK_SIZE) ? remaining : BigInt(CHUNK_SIZE));
            const slice = Buffer.allocUnsafe(toRead);
            const { bytesRead } = await zipHandle.read(slice, 0, toRead, cursor);
            if (bytesRead <= 0) throw Error(t('资料库文件数据块损坏。'));
            cursor += bytesRead;
            remaining -= BigInt(bytesRead);
            if (!inflate.write(slice.subarray(0, bytesRead))) await waitDrain(inflate);
          }
          inflate.end();
        } catch (err) {
          feedError = err;
          inflate.destroy(err instanceof Error ? err : new Error(String(err)));
        }
      })();
      for await (const raw of inflate) await writeChunk(raw as Buffer);
      await feed;
      if (feedError) throw feedError;
    }

    await new Promise<void>((res, rej) => {
      out.once('error', rej);
      out.end(() => res());
    });
    if (finishCrc32(crc) !== expectedCrc || written !== uncompSize) throw Error(t('资料库文件校验失败。'));
  } catch (err) {
    out.destroy();
    await rm(destPath, { force: true }).catch(() => {});
    throw err;
  }
}

export async function unpackZipToDirectoryStream(
  zipFile: string,
  targetDir: string,
  checkEntry?: (name: string, size: bigint) => void,
  onProgress?: (progress: ZipProgress) => void,
): Promise<void> {
  const handle = await open(zipFile, 'r');
  try {
    const fileSize = BigInt((await handle.stat()).size);
    if (fileSize < 22n) throw Error(t('资料库文件格式无效。'));
    const root = resolve(targetDir);
    await mkdir(root, { recursive: true });
    let doneBytes = 0;
    let doneFiles = 0;
    let lastEmit = 0;
    const totalBytes = Number(fileSize);
    for await (const { relName, dataStart, compSize, uncompSize, method, expectedCrc } of zipEntries(
      handle,
      fileSize,
    )) {
      checkEntry?.(relName, uncompSize);
      const dest = resolve(root, relName);
      if (!dest.startsWith(root + sep) && dest !== root) throw Error(t('资料库文件路径非法。'));

      await extractEntryStream(handle, dataStart, compSize, uncompSize, method, expectedCrc, dest);
      doneBytes += Number(compSize);
      doneFiles++;
      const now = Date.now();
      if (onProgress && now - lastEmit >= 80) {
        lastEmit = now;
        onProgress({ doneBytes: Math.min(doneBytes, totalBytes), totalBytes, doneFiles, totalFiles: doneFiles });
      }
    }
    onProgress?.({ doneBytes: totalBytes, totalBytes, doneFiles, totalFiles: doneFiles });
  } finally {
    await handle.close().catch(() => {});
  }
}
