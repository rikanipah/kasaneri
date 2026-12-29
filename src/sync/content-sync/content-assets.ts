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
import { dirname, join } from 'node:path';
import { callRustDomain } from '../../core/rust-core';
import { buildAssetRelativePath, isValidAssetRelativePath } from '../../core/asset-path';
import type { Asset } from '../../core/model';
import type { Repository } from '../../core/model';
import { isVersionId } from './content-versions';

export const CONTENT_ASSET_PATH = '/sync/content/asset';

export const CONTENT_ASSET_CHUNK = 256 * 1024;
const chunkSize = CONTENT_ASSET_CHUNK;

type AssetChunk = Pick<Asset, 'filename' | 'mime' | 'size'> & { offset: number; data: string };
type Transfer = { metadata: Omit<AssetChunk, 'offset' | 'data'>; path: string; offset: number; hash: Hash | null };
type PartialMeta = { filename: string; mime: string; size: number; offset: number; updatedAt: number };
type AssetResumePlan =
  | { action: 'none' }
  | { action: 'clear' }
  | { action: 'hash' }
  | { action: 'resume'; offset: number; size: number };
type AssetReceivePlan =
  | { ok: false; reason: 'invalidChunk' | 'badLength' | 'changed'; clear: boolean }
  | {
      ok: true;
      action: 'start' | 'resume' | 'append';
      nextOffset: number;
      done: boolean;
      verify: 'digest' | 'file' | null;
    };
type AssetReadPlan = { ok: true; length: number } | { ok: false };
type AssetVerifyPlan = { ok: boolean };

function safeRelativePath(id: string, path: string): boolean {
  return isValidAssetRelativePath(id, path);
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
  private verifyDigest(id: string, digest: string): boolean {
    return callRustDomain<AssetVerifyPlan>('planContentAssetVerify', { id, digest }).ok;
  }

  resume(id: string): { offset: number; size: number } | null {
    if (!isVersionId(id)) return null;
    const meta = this.readMeta(id);
    let file: { isFile: boolean; size: number } | null = null;
    try {
      const stat = lstatSync(this.partialPath(id), { throwIfNoEntry: false });
      if (stat?.isFile()) file = { isFile: true, size: stat.size };
    } catch {
      file = null;
    }
    const plan = callRustDomain<AssetResumePlan>('planContentAssetResume', {
      id,
      now: Date.now(),
      meta,
      file,
    });
    if (plan.action === 'clear') {
      this.clearPartial(id);
      return null;
    }
    if (plan.action === 'hash') {
      try {
        const digest = this.hashFile(this.partialPath(id));
        if (this.verifyDigest(id, digest)) this.finalize(id, meta as PartialMeta, this.partialPath(id));
        else this.clearPartial(id);
      } catch {
        this.clearPartial(id);
      }
      return null;
    }
    if (plan.action === 'resume') return { offset: plan.offset, size: plan.size };
    return null;
  }

  read(id: string, offset: number): AssetChunk | null {
    const local = localContentAsset(this.repository, id);
    if (!local) return null;
    const {
      asset: { filename, mime, size },
      path,
    } = local;
    const plan = callRustDomain<AssetReadPlan>('planContentAssetRead', { id, offset, size });
    if (!plan.ok) throw Error(t('附件读取位置无效。'));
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
    const transfer = this.transfers.get(id);
    const validId = isVersionId(id);
    const meta = !transfer && validId ? this.readMeta(id) : null;
    const partialExists = !transfer && validId ? existsSync(this.partialPath(id)) : false;
    const plan = callRustDomain<AssetReceivePlan>('planContentAssetReceive', {
      id,
      chunk,
      transfer: transfer
        ? {
            offset: transfer.offset,
            size: transfer.metadata.size,
            filename: transfer.metadata.filename,
            mime: transfer.metadata.mime,
            hasHash: transfer.hash !== null,
          }
        : null,
      meta,
      partialExists,
    });
    if (!plan.ok) {
      if (plan.reason === 'changed') {
        if (plan.clear) this.clearPartial(id);
        throw Error(t('附件分片位置或信息发生变化。'));
      }
      throw Error(t(plan.reason === 'badLength' ? '附件分片长度或编码不符。' : '收到无效的附件分片。'));
    }
    const { filename, mime, size, offset, data } = chunk;
    const bytes = Buffer.from(data, 'base64');
    let current = transfer;
    if (!current) {
      mkdirSync(this.directory, { recursive: true });
      const path = this.partialPath(id);
      if (plan.action === 'start') writeFileSync(path, '', { flag: 'w' });
      current = {
        metadata: { filename, mime, size },
        path,
        offset: plan.action === 'resume' ? offset : 0,
        hash: plan.action === 'start' ? createHash('sha256') : null,
      };
      this.transfers.set(id, current);
    }
    appendFileSync(current.path, bytes);
    current.hash?.update(bytes);
    const nextOffset = (current.offset = plan.nextOffset);
    this.writeMeta(id, { ...current.metadata, offset: nextOffset, updatedAt: Date.now() });
    if (!plan.done) return { nextOffset, done: false };

    const digest = plan.verify === 'digest' && current.hash ? current.hash.digest('hex') : this.hashFile(current.path);
    if (!this.verifyDigest(id, digest)) {
      this.clearPartial(id);
      this.transfers.delete(id);
      throw Error(t('附件 SHA-256 校验失败。'));
    }
    this.finalize(id, current.metadata, current.path);
    this.transfers.delete(id);
    return { nextOffset, done: true };
  }

  private finalize(id: string, meta: { filename: string; mime: string; size: number }, path: string): void {
    const existing = this.repository.getAsset(id);
    const relativePath =
      existing && safeRelativePath(id, existing.relativePath)
        ? existing.relativePath
        : buildAssetRelativePath(id, meta.filename);
    const target = join(this.directory, ...relativePath.split('/'));
    mkdirSync(dirname(target), { recursive: true });
    renameSync(path, target);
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
