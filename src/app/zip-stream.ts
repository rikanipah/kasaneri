/** 流式 ZIP/ZIP64 打包与解包，避免整文件常驻内存并突破 65,535 条目与 4 GiB 限制。 */
import { type BigIntStats, createReadStream, createWriteStream } from 'node:fs';
import { lstat, mkdir, open, readdir, rename, rm, stat, type FileHandle } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import type { Writable } from 'node:stream';
import { createDeflateRaw, createInflateRaw } from 'node:zlib';
import { t } from '../core/i18n';

const CHUNK_SIZE = 65536;
const ZIP32_MAX_SIZE = 0xffffffffn;
const ZIP32_SAFE_LOCAL = 0xfff00000n;
const ZIP32_MAX_ENTRIES = 0xffffn;
const ALREADY_COMPRESSED = /\.(?:png|jpe?g|webp|gif|avif|mp3|m4a|ogg|opus|mp4|webm|zip|gz|zst)$/i;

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

async function readExact(handle: FileHandle, pos: bigint, length: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(length);
  let offset = 0;
  let cursor = Number(pos);
  while (offset < length) {
    const { bytesRead } = await handle.read(buf, offset, length - offset, cursor);
    if (bytesRead <= 0) throw Error(t('资料库文件结构损坏。'));
    offset += bytesRead;
    cursor += bytesRead;
  }
  return buf;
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
  options?: { forceZip64?: boolean; beforePublish?: (file: BigIntStats) => Promise<void> },
): Promise<void> {
  const out = resolve(targetFile);
  await mkdir(dirname(out), { recursive: true });
  const stamp = `${process.pid}.${Date.now()}`;
  const tmp = `${out}.${stamp}.tmp`;
  const cdTmp = `${out}.${stamp}.cd.tmp`;
  const forceZip64 = Boolean(options?.forceZip64);

  let outHandle: FileHandle | null = null;
  let cdHandle: FileHandle | null = null;
  try {
    outHandle = await open(tmp, 'w+');
    cdHandle = await open(cdTmp, 'w+');
    let offset = 0n;
    let cdSize = 0n;
    let entryCount = 0n;

    for await (const { rel, full } of walkFiles(sourceDir)) {
      const declaredSize = BigInt((await stat(full)).size);
      const nameBuf = Buffer.from(rel, 'utf8');
      const alreadyCompressed = ALREADY_COMPRESSED.test(rel);
      const method = alreadyCompressed ? 0 : 8;
      const useZip64Local = forceZip64 || declaredSize >= ZIP32_SAFE_LOCAL;
      const localOffset = offset;

      const placeholder = buildLocalHeader(nameBuf, method, 0, 0n, declaredSize, useZip64Local);
      await writeFull(outHandle, placeholder, Number(localOffset));
      const dataStart = localOffset + BigInt(placeholder.length);
      const { crc, compSize, uncompSize } = await streamFileData(full, outHandle, dataStart, !alreadyCompressed);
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
        throw Error(t('移除导出期间资料已变化或附件不完整，原卡片未删除。请核对源库和目标。'));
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

function parseZip64Extra(extra: Buffer, uncomp32: number, comp32: number, offset32: number) {
  let uncompSize = BigInt(uncomp32);
  let compSize = BigInt(comp32);
  let localOffset = BigInt(offset32);
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const tag = extra.readUInt16LE(pos);
    const size = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + size > extra.length) break;
    if (tag === 0x0001) {
      let cur = pos;
      const end = pos + size;
      if (uncomp32 === 0xffffffff && cur + 8 <= end) {
        uncompSize = extra.readBigUInt64LE(cur);
        cur += 8;
      }
      if (comp32 === 0xffffffff && cur + 8 <= end) {
        compSize = extra.readBigUInt64LE(cur);
        cur += 8;
      }
      if (offset32 === 0xffffffff && cur + 8 <= end) localOffset = extra.readBigUInt64LE(cur);
      break;
    }
    pos += size;
  }
  return { uncompSize, compSize, localOffset };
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

export async function unpackZipToDirectoryStream(zipFile: string, targetDir: string): Promise<void> {
  const handle = await open(zipFile, 'r');
  try {
    const fileSize = BigInt((await handle.stat()).size);
    if (fileSize < 22n) throw Error(t('资料库文件格式无效。'));
    const tailLen = Number(fileSize < 65557n ? fileSize : 65557n);
    const tailStart = fileSize - BigInt(tailLen);
    const tail = await readExact(handle, tailStart, tailLen);

    let eocdInTail = -1;
    for (let i = tail.length - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50) {
        eocdInTail = i;
        break;
      }
    }
    if (eocdInTail < 0) throw Error(t('资料库文件格式无效。'));
    const eocdPos = tailStart + BigInt(eocdInTail);
    let entryCount = BigInt(tail.readUInt16LE(eocdInTail + 10));
    let cdOffset = BigInt(tail.readUInt32LE(eocdInTail + 16));

    if (eocdPos >= 20n) {
      const locator = await readExact(handle, eocdPos - 20n, 20);
      if (locator.readUInt32LE(0) === 0x07064b50) {
        const z64Offset = locator.readBigUInt64LE(8);
        if (z64Offset + 56n > fileSize) throw Error(t('资料库文件结构损坏。'));
        const z64 = await readExact(handle, z64Offset, 56);
        if (z64.readUInt32LE(0) !== 0x06064b50) throw Error(t('资料库文件结构损坏。'));
        entryCount = z64.readBigUInt64LE(32);
        cdOffset = z64.readBigUInt64LE(48);
      }
    }

    const root = resolve(targetDir);
    await mkdir(root, { recursive: true });
    let pos = cdOffset;
    for (let i = 0n; i < entryCount; i++) {
      if (pos + 46n > fileSize) throw Error(t('资料库文件结构损坏。'));
      const cd = await readExact(handle, pos, 46);
      if (cd.readUInt32LE(0) !== 0x02014b50) throw Error(t('资料库文件结构损坏。'));
      const method = cd.readUInt16LE(10);
      const expectedCrc = cd.readUInt32LE(16);
      const comp32 = cd.readUInt32LE(20);
      const uncomp32 = cd.readUInt32LE(24);
      const nameLen = cd.readUInt16LE(28);
      const extraLen = cd.readUInt16LE(30);
      const commentLen = cd.readUInt16LE(32);
      const offset32 = cd.readUInt32LE(42);
      const variableLen = nameLen + extraLen + commentLen;
      if (pos + 46n + BigInt(variableLen) > fileSize) throw Error(t('资料库文件结构损坏。'));
      const varBuf = variableLen ? await readExact(handle, pos + 46n, variableLen) : Buffer.alloc(0);
      const relName = varBuf.subarray(0, nameLen).toString('utf8');
      const extra = varBuf.subarray(nameLen, nameLen + extraLen);
      pos += 46n + BigInt(variableLen);

      if (!relName || relName.endsWith('/')) continue;
      if (relName.includes('\0')) throw Error(t('资料库文件路径非法。'));
      const dest = resolve(root, relName);
      if (!dest.startsWith(root + sep) && dest !== root) throw Error(t('资料库文件路径非法。'));

      const { uncompSize, compSize, localOffset } = parseZip64Extra(extra, uncomp32, comp32, offset32);
      if (localOffset + 30n > fileSize) throw Error(t('资料库文件数据块损坏。'));
      const local = await readExact(handle, localOffset, 30);
      if (local.readUInt32LE(0) !== 0x04034b50) throw Error(t('资料库文件数据块损坏。'));
      const dataStart = localOffset + 30n + BigInt(local.readUInt16LE(26) + local.readUInt16LE(28));
      if (dataStart + compSize > fileSize) throw Error(t('资料库文件数据块损坏。'));

      await extractEntryStream(handle, dataStart, compSize, uncompSize, method, expectedCrc, dest);
    }
  } finally {
    await handle.close().catch(() => {});
  }
}
