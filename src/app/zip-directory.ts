/** 按中央目录顺序读取 ZIP 和 ZIP64 条目，核对偏移量和数据范围。 */
import type { FileHandle } from 'node:fs/promises';
import { t } from '../core/i18n';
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

async function directory(handle: FileHandle, fileSize: bigint) {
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

  return { entryCount, cdOffset };
}
export async function* zipEntries(handle: FileHandle, fileSize: bigint) {
  const { entryCount, cdOffset } = await directory(handle, fileSize);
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
    const { uncompSize, compSize, localOffset } = parseZip64Extra(extra, uncomp32, comp32, offset32);
    if (localOffset + 30n > fileSize) throw Error(t('资料库文件数据块损坏。'));
    const local = await readExact(handle, localOffset, 30);
    if (local.readUInt32LE(0) !== 0x04034b50) throw Error(t('资料库文件数据块损坏。'));
    const dataStart = localOffset + 30n + BigInt(local.readUInt16LE(26) + local.readUInt16LE(28));
    if (dataStart + compSize > fileSize) throw Error(t('资料库文件数据块损坏。'));

    yield { relName, dataStart, compSize, uncompSize, method, expectedCrc };
  }
}
