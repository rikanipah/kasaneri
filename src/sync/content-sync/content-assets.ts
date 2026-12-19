/** 读取和接收附件分块，管理续传、校验及落盘。 */
import { t } from '../../core/i18n';
import { createHash, type Hash } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { extname, join } from 'node:path';
import type { Asset } from '../../core/model';
import type { Repository } from '../../core/model';
import { isVersionId } from './content-versions';

export const CONTENT_ASSET_PATH = '/sync/content/asset';

export const CONTENT_ASSET_CHUNK = 256 * 1024;
const chunkSize = CONTENT_ASSET_CHUNK;
const mimePattern = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/iu;

const partialRetentionMs = 7 * 24 * 60 * 60 * 1000;

type AssetChunk = Pick<Asset, 'filename' | 'mime' | 'size'> & { offset: number; data: string };
type Transfer = { metadata: Omit<AssetChunk, 'offset' | 'data'>; path: string; offset: number; hash: Hash | null };
type PartialMeta = { filename: string; mime: string; size: number; offset: number; updatedAt: number };

function safeRelativePath(id: string, path: string): boolean {
  return path === id || (path.startsWith(id) && /^\.[a-z0-9.]{1,11}$/u.test(path.slice(id.length)));
}

type AssetReader = Readonly<Pick<Repository, 'dataDir' | 'getAsset'>>;
type AssetReceiver = AssetReader & {
  readonly sync: Pick<Repository['sync'], 'upsertSyncedAsset'>;
};

export function localContentAsset(repository: AssetReader, id: string): { asset: Asset; path: string } | null {
  if (!isVersionId(id)) return null;
  const asset = repository.getAsset(id);
  if (!asset || !safeRelativePath(id, asset.relativePath)) return null;
  const path = join(repository.dataDir, 'assets', asset.relativePath);
  try {
    const file = lstatSync(path, { throwIfNoEntry: false });
    return file?.isFile() && file.size === asset.size ? { asset, path } : null;
  } catch {
    return null;
  }
}

export class ContentAssets {
  private transfers = new Map<string, Transfer>();
  constructor(private readonly repository: AssetReceiver) {}
  private get directory() {
    return join(this.repository.dataDir, 'assets');
  }

  private partialPath(id: string) {
    return join(this.directory, '.sync-' + id + '.partial');
  }
  private metaPath(id: string) {
    return this.partialPath(id) + '.json';
  }
  private readMeta(id: string): PartialMeta | null {
    try {
      return JSON.parse(readFileSync(this.metaPath(id), 'utf8')) as PartialMeta;
    } catch {
      return null;
    }
  }
  private writeMeta(id: string, meta: PartialMeta): void {
    try {
      writeFileSync(this.metaPath(id), JSON.stringify(meta), 'utf8');
    } catch {
      // 续传元信息写入失败时下次从头重传即可
    }
  }
  private clearPartial(id: string): void {
    try {
      rmSync(this.partialPath(id), { force: true });
    } catch {
      // 临时分片文件可能已不存在
    }
    try {
      rmSync(this.metaPath(id), { force: true });
    } catch {
      // 续传元信息文件可能已不存在
    }
  }

  resume(id: string): { offset: number; size: number } | null {
    if (!isVersionId(id)) return null;
    const meta = this.readMeta(id);
    if (!meta) return null;
    if (Date.now() - (Number(meta.updatedAt) || 0) > partialRetentionMs) {
      this.clearPartial(id);
      return null;
    }
    try {
      const file = lstatSync(this.partialPath(id), { throwIfNoEntry: false });
      if (!file?.isFile()) {
        this.clearPartial(id);
        return null;
      }
      if (file.size === meta.size) {
        if (this.hashFile(this.partialPath(id)) === id) this.finalize(id, meta, this.partialPath(id));
        else this.clearPartial(id);
        return null;
      }
      if (file.size !== meta.offset || file.size > meta.size) {
        this.clearPartial(id);
        return null;
      }
      return { offset: Number(meta.offset) || 0, size: Number(meta.size) || 0 };
    } catch {
      this.clearPartial(id);
      return null;
    }
  }

  read(id: string, offset: number): AssetChunk | null {
    const local = localContentAsset(this.repository, id);
    if (!local) return null;
    const {
      asset: { filename, mime, size },
      path,
    } = local;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw Error(t('附件读取位置无效。'));
    const buffer = Buffer.alloc(Math.min(chunkSize, size - offset));
    const file = openSync(path, 'r');
    try {
      let length = 0;
      while (length < buffer.length) {
        const read = readSync(file, buffer, length, buffer.length - length, offset + length);
        if (!read) return null;
        length += read;
      }
    } finally {
      closeSync(file);
    }
    return { filename, mime, size, offset, data: buffer.toString('base64') };
  }

  receive(id: string, chunk: AssetChunk): { nextOffset: number; done: boolean } {
    if (
      !isVersionId(id) ||
      !chunk ||
      typeof chunk.filename !== 'string' ||
      !chunk.filename ||
      /[\x00-\x1f\x7f/\\]/u.test(chunk.filename) ||
      chunk.filename.length > 255 ||
      typeof chunk.mime !== 'string' ||
      chunk.mime.length > 127 ||
      !mimePattern.test(chunk.mime) ||
      !Number.isSafeInteger(chunk.size) ||
      chunk.size < 0 ||
      !Number.isSafeInteger(chunk.offset) ||
      chunk.offset < 0 ||
      chunk.offset > chunk.size ||
      typeof chunk.data !== 'string' ||
      chunk.data.length > Math.ceil(chunkSize / 3) * 4
    ) {
      throw Error(t('收到无效的附件分片。'));
    }
    const { filename, mime, size, offset, data } = chunk;
    const bytes = Buffer.from(data, 'base64');
    if (
      bytes.length !== Math.min(chunkSize, size - offset) ||
      bytes.toString('base64') !== data ||
      (!bytes.length && size !== 0)
    )
      throw Error(t('附件分片长度或编码不符。'));
    let transfer = this.transfers.get(id);
    if (!transfer) {
      mkdirSync(this.directory, { recursive: true });
      const path = this.partialPath(id);
      const meta = this.readMeta(id);
      const resuming =
        offset > 0 &&
        meta &&
        meta.offset === offset &&
        meta.size === size &&
        meta.filename === filename &&
        meta.mime === mime &&
        existsSync(path);
      if (offset !== 0 && !resuming) {
        this.clearPartial(id);
        throw Error(t('附件分片位置或信息发生变化。'));
      }
      if (!resuming) {
        writeFileSync(path, '', { flag: 'w' });
      }
      transfer = {
        metadata: { filename, mime, size },
        path,
        offset: resuming ? offset : 0,
        hash: resuming ? null : createHash('sha256'),
      };
      this.transfers.set(id, transfer);
    }
    if (
      transfer.offset !== offset ||
      transfer.metadata.size !== size ||
      transfer.metadata.filename !== filename ||
      transfer.metadata.mime !== mime
    ) {
      throw Error(t('附件分片位置或信息发生变化。'));
    }
    appendFileSync(transfer.path, bytes);
    transfer.hash?.update(bytes);
    const nextOffset = (transfer.offset += bytes.length);
    this.writeMeta(id, { ...transfer.metadata, offset: nextOffset, updatedAt: Date.now() });
    if (nextOffset < size) return { nextOffset, done: false };

    const digest = transfer.hash ? transfer.hash.digest('hex') : this.hashFile(transfer.path);
    if (digest !== id) {
      this.clearPartial(id);
      this.transfers.delete(id);
      throw Error(t('附件 SHA-256 校验失败。'));
    }
    this.finalize(id, transfer.metadata, transfer.path);
    this.transfers.delete(id);
    return { nextOffset, done: true };
  }

  private finalize(id: string, meta: { filename: string; mime: string; size: number }, path: string): void {
    const existing = this.repository.getAsset(id);
    const extension = extname(meta.filename)
      .toLowerCase()
      .replace(/[^a-z0-9.]/gu, '')
      .slice(0, 12);
    const relativePath =
      existing && safeRelativePath(id, existing.relativePath) ? existing.relativePath : id + extension;
    mkdirSync(this.directory, { recursive: true });
    renameSync(path, join(this.directory, relativePath));
    try {
      rmSync(this.metaPath(id), { force: true });
    } catch {
      // 落盘后清理可选元信息文件，忽略不存在错误
    }
    this.repository.sync.upsertSyncedAsset(id, meta.filename, meta.mime, meta.size, relativePath);
  }

  private hashFile(path: string): string {
    const hash = createHash('sha256');
    const buffer = Buffer.alloc(chunkSize);
    const file = openSync(path, 'r');
    try {
      for (;;) {
        const read = readSync(file, buffer, 0, buffer.length, null);
        if (!read) break;
        hash.update(buffer.subarray(0, read));
      }
    } finally {
      closeSync(file);
    }
    return hash.digest('hex');
  }

  abort(id: string): void {
    const transfer = this.transfers.get(id);
    if (!transfer) return;
    this.transfers.delete(id);
    this.writeMeta(id, { ...transfer.metadata, offset: transfer.offset, updatedAt: Date.now() });
  }

  close(): void {
    for (const id of this.transfers.keys()) this.abort(id);
  }
}
