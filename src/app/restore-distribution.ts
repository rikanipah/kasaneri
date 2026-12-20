// 只发送已确认的回溯基线。分发文件随暂存库一起换入，普通编辑不再改变它。
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { t } from '../core/i18n';
import type { RestoreChannel, RestoreOffer, RestoreLine } from '../core/model';
import { ContentJournal } from '../sync/content-sync';
import { Repository } from '../data/database';
import { resetForceConflicts, stripLocalHistory } from '../data/force-copy';
import { prepareDistributedCopy } from '../data/snapshot-io';
import { knownForks, rememberFork } from './restore-forks';
import { writeSnapshot, validateSnapshot } from './snapshot';
import { packDirectoryToZipStream, unpackZipToDirectoryStream } from './zip-stream';

const archive = 'recovery.zip',
  metadata = 'recovery.json',
  blockSize = 512 * 1024;
const bad = () => Error(t('资料库完整性校验失败。'));
const hashId = (id: unknown) => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id);
function valid(o: RestoreOffer, sharedId: string) {
  return (
    o?.sharedId === sharedId &&
    (o.force === undefined || o.force === true) &&
    hashId(o.generation) &&
    hashId(o.source) &&
    hashId(o.digest) &&
    Number.isSafeInteger(o.uses) &&
    o.uses > 0 &&
    Number.isSafeInteger(o.size) &&
    o.size > 0 &&
    Array.isArray(o.parents) &&
    o.parents.length <= 256 &&
    o.parents.every(p => p === null || hashId(p)) &&
    !o.parents.includes(o.generation)
  );
}
async function previous(dir: string, sharedId: string) {
  const path = join(dir, metadata);
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > 32768) return;
    const offer = JSON.parse(await readFile(path, 'utf8'));
    if (valid(offer, sharedId)) return offer as RestoreOffer;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
export type ReceivedRestore = { offer: RestoreOffer; zip: string; folder: string; check: (commit?: boolean) => void };
export function distributeRestore(sharedId: string, received?: ReceivedRestore, force = false) {
  return {
    incoming: received?.offer,
    beforeReplace: () => received?.check(true),
    async publish(prepared: string, live: string, line: RestoreLine) {
      const zip = join(prepared, archive);
      let offer: RestoreOffer;
      if (received) {
        if (received.offer.sharedId !== sharedId) throw bad();
        await copyFile(received.zip, zip);
        offer = received.offer;
      } else {
        const prior = await previous(live, sharedId);
        if (prior && prior.generation === line.parents[0])
          line.parents = [...line.parents, ...prior.parents].slice(0, 256);
        if (force && prior?.force && prior.generation === line.parents[0]) {
          const others = knownForks(live, sharedId, prior.generation);
          line.parents = [...new Set([prior.generation, ...others, ...line.parents])].slice(0, 256);
        }
        // 未发送的内容也要有共同父版本，否则恢复后的首次编辑会被两端当作独立新建。
        if (force) resetForceConflicts(join(prepared, 'library.sqlite'));
        const db = new Repository(prepared);
        try {
          new ContentJournal(db).prepareFullSync();
        } finally {
          db.close();
        }
        const snap = await writeSnapshot(prepared, dirname(prepared), file => {
          prepareDistributedCopy(file);
          if (force) stripLocalHistory(file);
        });
        await packDirectoryToZipStream(snap, zip);
        const hash = createHash('sha256');
        for await (const chunk of createReadStream(zip)) hash.update(chunk);
        offer = {
          ...line,
          sharedId,
          size: (await lstat(zip)).size,
          digest: hash.digest('hex'),
          ...(force ? { force: true as const } : {}),
        };
      }
      if (!valid(offer, sharedId)) throw bad();
      await writeFile(join(prepared, metadata), JSON.stringify(offer), { flag: 'wx' });
    },
  };
}
export function createRestoreChannel(
  resolve: (sharedId: string) => string,
  apply: (sharedId: string, received: ReceivedRestore) => Promise<void>,
  report: (error: unknown) => void,
  pauseFork?: (sharedId: string) => Promise<void>,
): RestoreChannel {
  const busy = new Set<string>();
  return {
    async read(sharedId, generation, from, offset) {
      const dir = resolve(sharedId);
      const offer = await previous(dir, sharedId);
      if (!offer || offer.generation !== generation) return null;
      if (!offer.parents.includes(from)) {
        if (offer.force && from && from !== generation && offset === 0) return { offer, bytes: '' };
        return null;
      }
      if (!Number.isSafeInteger(offset) || offset < 0 || offset >= offer.size || offset % blockSize) throw bad();
      const path = join(dir, archive);
      const info = await lstat(path);
      if (!info.isFile() || info.size !== offer.size) throw bad();
      const f = await open(path, 'r');
      try {
        const buf = Buffer.alloc(Math.min(blockSize, offer.size - offset));
        if ((await f.read(buf, 0, buf.length, offset)).bytesRead !== buf.length) throw bad();
        return { offer, bytes: buf.toString('base64') };
      } finally {
        await f.close();
      }
    },
    async receive(sharedId, from, read, check) {
      if (busy.has(sharedId)) return true;
      busy.add(sharedId);
      let stage: string | undefined,
        firstScheduled = false;
      try {
        const first = await read(0);
        if (!first) return false;
        const { offer } = first;
        if (first.bytes === '' && from && valid(offer, sharedId) && offer.force && !offer.parents.includes(from)) {
          check();
          const dir = resolve(sharedId);
          const local = await previous(dir, sharedId);
          if (
            local?.force &&
            local.generation === from &&
            from !== offer.generation &&
            !local.parents.includes(offer.generation)
          ) {
            check();
            if (resolve(sharedId) !== dir) throw bad();
            if (pauseFork) setImmediate(() => void pauseFork(sharedId).catch(report));
            rememberFork(dir, sharedId, from, offer.generation);
            throw Error(t('两端都发起过强制同步，已阻止覆盖。请在要保留的设备上重新确认强制同步。'));
          }
          return false;
        }
        if (!valid(offer, sharedId) || !offer.parents.includes(from)) throw bad();
        check();
        stage = await mkdtemp(join(dirname(resolve(sharedId)), '.ir-receive-'));
        const dir = stage,
          zip = join(dir, archive),
          folder = join(dir, 'snapshot');
        const f = await open(zip, 'wx'),
          hash = createHash('sha256');
        try {
          for (let offset = 0; offset < offer.size; offset += blockSize) {
            check();
            const block = offset === 0 ? first : await read(offset);
            if (!block || JSON.stringify(block.offer) !== JSON.stringify(offer) || typeof block.bytes !== 'string')
              throw bad();
            const buf = Buffer.from(block.bytes, 'base64');
            if (buf.length !== Math.min(blockSize, offer.size - offset)) throw bad();
            hash.update(buf);
            await f.writeFile(buf);
          }
        } finally {
          await f.close();
        }
        if (hash.digest('hex') !== offer.digest) throw bad();
        check();
        await unpackZipToDirectoryStream(zip, folder);
        await validateSnapshot(folder);
        const latest = await read(0);
        if (!latest || JSON.stringify(latest.offer) !== JSON.stringify(offer)) throw bad();
        check();
        // 必须退出当前同步回合后再停同步，否则停用过程会等待自身。
        setImmediate(
          () =>
            void apply(sharedId, { offer, folder, zip, check })
              .catch(report)
              .finally(async () => {
                busy.delete(sharedId);
                await rm(dir, { recursive: true, force: true }).catch(() => {});
              }),
        );
        firstScheduled = true;
        stage = undefined;
        return true;
      } finally {
        if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
        if (!firstScheduled) busy.delete(sharedId);
      }
    },
  };
}
