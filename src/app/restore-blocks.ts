/** 分块传输只复用相同偏移、长度和摘要的旧块。缺少旧文件或遇到旧协议时照常下载。 */
import { createHash } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import type { RestoreBlock, RestoreChannel, RestoreOffer } from '../core/model';
import { t } from '../core/i18n';

export const blockSize = 512 * 1024;
const bad = () => Error(t('资料库完整性校验失败。'));
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function bytesAt(path: string, size: number, offset: number, length: number) {
  const info = await lstat(path);
  if (!info.isFile() || info.size !== size || offset + length > size) throw bad();
  const file = await open(path, 'r');
  try {
    const bytes = Buffer.alloc(length);
    if ((await file.read(bytes, 0, length, offset)).bytesRead !== length) throw bad();
    return bytes;
  } finally {
    await file.close();
  }
}

export async function sendBlock(path: string, offer: RestoreOffer, offset: number, knownBlock?: string): Promise<RestoreBlock> {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset >= offer.size || offset % blockSize) throw bad();
  const bytes = await bytesAt(path, offer.size, offset, Math.min(blockSize, offer.size - offset));
  if (offset && knownBlock && digest(bytes) === knownBlock) return { offer, bytes: '', reuse: knownBlock };
  return { offer, bytes: bytes.toString('base64') };
}

export async function receiveBlock(
  read: Parameters<RestoreChannel['receive']>[2], first: RestoreBlock, offset: number,
  adopt: boolean, previousPath: string, local?: RestoreOffer,
) {
  const length = Math.min(blockSize, first.offer.size - offset);
  const previous = offset && local && offset + length <= local.size
    ? await bytesAt(previousPath, local.size, offset, length).catch(() => undefined) : undefined;
  const known = previous ? digest(previous) : undefined;
  const block = offset === 0 ? first : await read(offset, undefined, adopt || undefined, known);
  if (!block || JSON.stringify(block.offer) !== JSON.stringify(first.offer) || typeof block.bytes !== 'string') throw bad();
  if (block.reuse !== undefined) {
    if (!previous || block.reuse !== known || block.bytes !== '') throw bad();
    return previous;
  }
  const bytes = Buffer.from(block.bytes, 'base64');
  if (bytes.length !== length) throw bad();
  return bytes;
}
