// 只发送已确认的回溯基线。分发文件随暂存库一起换入，普通编辑不再改变它。
import { createHash } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync } from 'node:fs';
import { copyFile, lstat, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { t } from '../core/i18n';
import type { ForceForkInfo, ForceSyncProgress, RestoreChannel, RestoreOffer, RestoreLine } from '../core/model';
import { ContentJournal } from '../sync/content-sync';
import { blockSize, receiveBlock, sendBlock } from './restore-blocks';
import { requireUnchangedBaseline, saveForceIndex } from './force-index';
import { localWriteGuard } from '../data/local-write-guard';
import { Repository } from '../data/database';
import { resetForceConflicts, stripLocalHistory } from '../data/force-copy';
import { prepareDistributedCopy } from '../data/snapshot-io';
import { extractAndroid } from './android-package';
import { knownForkDetails, knownForks, rememberFork, type ForkPeerMeta } from './restore-forks';
import { writeSnapshot, validateSnapshot } from './snapshot';
import { packDirectoryToZipStream, unpackZipToDirectoryStream } from './zip-stream';

const archive = 'recovery.zip',
  metadata = 'recovery.json';
const bad = () => Error(t('资料库完整性校验失败。'));
const lstatSyncSafe = (path: string) => {
  const info = lstatSync(path, { throwIfNoEntry: false });
  return info && info.isFile() && info.size <= 32768 ? info : undefined;
};
const readFileSyncSafe = (path: string) => readFileSync(path, 'utf8');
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
    !o.parents.includes(o.generation) &&
    (o.initiatorName === undefined || (typeof o.initiatorName === 'string' && o.initiatorName.length <= 80)) &&
    (o.createdAt === undefined || (typeof o.createdAt === 'number' && Number.isFinite(o.createdAt) && o.createdAt > 0))
  );
}
export async function readRestoreOffer(dir: string, sharedId: string) {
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
export type ReceivedRestore = {
  offer: RestoreOffer;
  zip: string;
  folder: string;
  check: (commit?: boolean) => void;
  adoptedFrom?: string | null;
};
const formatMb = (bytes: number) => (bytes / (1024 * 1024)).toFixed(1) + ' MB';
const capParents = (parents: (string | null)[]) => {
  const unique = [...new Set(parents)];
  if (unique.length <= 256) return unique;
  const hasNull = unique.includes(null);
  const head = unique.filter(p => p !== null).slice(0, hasNull ? 255 : 256);
  return hasNull ? [...head, null] : head;
};
export type ForceDistributeOptions = {
  initiatorName?: string;
  createdAt?: number;
  extraParents?: string[];
  onProgress?: (progress: ForceSyncProgress) => void;
};
export function distributeRestore(
  sharedId: string,
  received?: ReceivedRestore,
  force: boolean | ForceDistributeOptions = false,
) {
  const isForce = Boolean(force);
  const forceMeta = typeof force === 'object' ? force : undefined;
  const emit = (stage: string, percent: number, detail?: string, done?: number, total?: number) => {
    forceMeta?.onProgress?.({
      sharedId,
      stage,
      percent: Math.max(0, Math.min(100, Math.round(percent))),
      detail,
      done,
      total,
    });
  };
  return {
    incoming:
      received?.adoptedFrom !== undefined && received.offer.force
        ? {
            ...received.offer,
            parents: received.offer.parents.includes(received.adoptedFrom)
              ? received.offer.parents
              : [...received.offer.parents, received.adoptedFrom],
          }
        : received?.offer,
    beforeReplace: () => received?.check(true),
    async publish(prepared: string, live: string, line: RestoreLine) {
      const zip = join(prepared, archive);
      let offer: RestoreOffer;
      if (received) {
        if (received.offer.sharedId !== sharedId) throw bad();
        await copyFile(received.zip, zip);
        offer = received.offer;
      } else {
        const prior = await readRestoreOffer(live, sharedId);
        if (prior && prior.generation === line.parents[0])
          line.parents = capParents([...line.parents, ...prior.parents]);
        if (isForce && prior?.force && prior.generation === line.parents[0]) {
          const others = knownForks(live, sharedId, prior.generation);
          line.parents = capParents([prior.generation, ...others, ...line.parents]);
        }
        if (isForce && forceMeta?.extraParents?.length) {
          const extras = forceMeta.extraParents.filter(id => hashId(id) && id !== line.generation);
          if (extras.length) line.parents = capParents([...extras, ...line.parents]);
        }
        // 未发送的内容也要有共同父版本，否则恢复后的首次编辑会被两端当作独立新建。
        if (isForce) resetForceConflicts(join(prepared, 'library.sqlite'));
        const db = new Repository(prepared);
        try {
          new ContentJournal(db).prepareFullSync();
        } finally {
          db.close();
        }
        emit(t('正在生成快照…'), 30);
        const snap = await writeSnapshot(prepared, dirname(prepared), file => {
          prepareDistributedCopy(file);
          if (isForce) stripLocalHistory(file);
        });
        try {
          emit(t('正在打包快照…'), 40);
          await packDirectoryToZipStream(snap, zip, {
            onProgress: p => {
              const ratio = p.totalBytes > 0 ? Math.min(1, p.doneBytes / p.totalBytes) : 1;
              emit(
                t('正在打包快照…'),
                40 + ratio * 35,
                p.totalBytes > 0
                  ? `${formatMb(p.doneBytes)} / ${formatMb(p.totalBytes)}`
                  : `${p.doneFiles} / ${p.totalFiles}`,
                p.doneBytes,
                p.totalBytes,
              );
            },
          });
        } finally {
          // 先释放打包用的临时快照，避免与回溯前存档重叠。占用中的文件由换库外层再次清理。
          await rm(snap, { recursive: true, force: true }).catch(() => {});
        }
        emit(t('正在校验完整性…'), 78);
        const hash = createHash('sha256');
        const zipSize = (await lstat(zip)).size;
        let hashed = 0;
        let lastHashEmit = 0;
        for await (const chunk of createReadStream(zip)) {
          hash.update(chunk);
          hashed += chunk.length;
          const now = Date.now();
          if (now - lastHashEmit >= 80) {
            lastHashEmit = now;
            const ratio = zipSize > 0 ? Math.min(1, hashed / zipSize) : 1;
            emit(t('正在校验完整性…'), 78 + ratio * 10, `${formatMb(hashed)} / ${formatMb(zipSize)}`, hashed, zipSize);
          }
        }
        emit(t('正在校验完整性…'), 88, `${formatMb(zipSize)} / ${formatMb(zipSize)}`, zipSize, zipSize);
        const initiatorName = forceMeta?.initiatorName?.trim().slice(0, 80);
        const createdAt =
          typeof forceMeta?.createdAt === 'number' && Number.isFinite(forceMeta.createdAt) && forceMeta.createdAt > 0
            ? forceMeta.createdAt
            : undefined;
        offer = {
          ...line,
          sharedId,
          size: zipSize,
          digest: hash.digest('hex'),
          ...(isForce ? { force: true as const } : {}),
          ...(isForce && initiatorName ? { initiatorName } : {}),
          ...(isForce && createdAt ? { createdAt } : {}),
        };
      }
      if (!valid(offer, sharedId)) throw bad();
      if (offer.force) await saveForceIndex(prepared, offer);
      await writeFile(join(prepared, metadata), JSON.stringify(offer), { flag: 'wx' });
    },
  };
}
export function createRestoreChannel(
  resolve: (sharedId: string) => string,
  apply: (sharedId: string, received: ReceivedRestore) => Promise<void>,
  report: (error: unknown) => void,
  pauseFork?: (sharedId: string) => Promise<void>,
  onProgress?: (progress: ForceSyncProgress) => void,
): RestoreChannel {
  const busy = new Set<string>();
  const forked = new Map<string, ForceForkInfo>();
  const notice = () => t('两端都发起过强制同步，已阻止覆盖。请在要保留的设备上重新确认强制同步。');
  function blockFork(dir: string, offer: RestoreOffer, remote: string, meta?: ForkPeerMeta) {
    const { sharedId, generation } = offer;
    if (resolve(sharedId) !== dir) throw bad();
    // 等当前请求返回后再暂停，避免等待自身，也让另一端收到本机代次。
    if (pauseFork) setImmediate(() => void pauseFork(sharedId).catch(report));
    rememberFork(dir, sharedId, generation, remote, meta);
    const prev = forked.get(sharedId);
    forked.set(sharedId, {
      sharedId,
      generation: remote,
      peerName: meta?.peerName ?? prev?.peerName,
      peerDeviceId: meta?.peerDeviceId ?? prev?.peerDeviceId,
      at: meta?.at ?? prev?.at,
    });
  }
  return {
    async lineage(sharedId) {
      const offer = await readRestoreOffer(resolve(sharedId), sharedId);
      return offer?.force ? { generation: offer.generation, parents: offer.parents } : undefined;
    },
    forkWarning: sharedId => (forked.has(sharedId) ? notice() : undefined),
    forkInfo: sharedId => {
      const mem = forked.get(sharedId);
      if (mem) return mem;
      try {
        const dir = resolve(sharedId);
        const metaPath = join(dir, metadata);
        const info = lstatSyncSafe(metaPath);
        if (!info) return undefined;
        const offer = JSON.parse(readFileSyncSafe(metaPath)) as RestoreOffer;
        if (!valid(offer, sharedId) || !offer.force) return undefined;
        const details = knownForkDetails(dir, sharedId, offer.generation);
        const latest = details.at(-1);
        if (!latest) return undefined;
        return { sharedId, ...latest };
      } catch {
        return undefined;
      }
    },
    async read(sharedId, generation, from, offset, peer) {
      const dir = resolve(sharedId);
      const offer = await readRestoreOffer(dir, sharedId);
      if (!offer || offer.generation !== generation) return null;
      if (peer?.inspect && offset === 0) {
        if (!offer.force || from === generation) return null;
        return { offer, bytes: '' };
      }
      const adopt = Boolean(peer?.adopt && offer.force && peer.permitted());
      if (!offer.parents.includes(from) && !adopt) {
        if (offer.force && from && from !== generation && offset === 0) {
          // 一方先暂停会阻断反向请求。仅在双方均强制且互非祖先时记住分叉。
          const parents = peer?.forceParents;
          if (parents !== undefined) {
            if (
              !hashId(from) ||
              !Array.isArray(parents) ||
              parents.length > 256 ||
              !parents.every(p => p === null || hashId(p)) ||
              parents.includes(from)
            )
              throw bad();
            if (!parents.includes(generation) && peer?.permitted()) {
              blockFork(dir, offer, from, { peerName: peer.peerName, peerDeviceId: peer.peerDeviceId });
            }
          }
          return { offer, bytes: '' };
        }
        return null;
      }
      return sendBlock(join(dir, archive), offer, offset, peer?.knownBlock);
    },
    async receive(sharedId, from, read, check, options) {
      if (busy.has(sharedId)) {
        if (options?.adopt) throw Error(t('已有导入任务正在进行。'));
        return true;
      }
      busy.add(sharedId);
      let stage: string | undefined,
        firstScheduled = false,
        guard: ReturnType<typeof localWriteGuard> | undefined;
      const closeGuard = () => {
        guard?.close();
        guard = undefined;
      };
      let checkBaseline: (() => void) | undefined;
      const verify = (commit?: boolean) => {
        check(commit);
        // 提交前 restoreSnapshot 会先写操作前保护存档，其修订变化不是用户新修改；下载窗口内已逐块守护。
        if (commit) {
          closeGuard();
          checkBaseline?.();
          return;
        }
        if (guard?.changed()) throw Error(t('卡片状态已变化，请重新确认。'));
      };
      try {
        const adopt = Boolean(options?.adopt);
        const live = resolve(sharedId);
        guard = localWriteGuard(live);
        const local = await readRestoreOffer(live, sharedId);
        const first = await read(
          0,
          !adopt && local?.force && local.generation === from ? local.parents : undefined,
          adopt || undefined,
        );
        if (!first) return false;
        const { offer } = first;
        if (
          !adopt &&
          first.bytes === '' &&
          from &&
          valid(offer, sharedId) &&
          offer.force &&
          !offer.parents.includes(from)
        ) {
          verify();
          if (
            live &&
            local?.force &&
            local.generation === from &&
            from !== offer.generation &&
            !local.parents.includes(offer.generation)
          ) {
            blockFork(live, local, offer.generation, {
              peerName: offer.initiatorName ?? options?.peerName,
              peerDeviceId: options?.peerDeviceId,
              at: offer.createdAt,
            });
            throw Error(notice());
          }
          return false;
        }
        if (!valid(offer, sharedId) || (!offer.parents.includes(from) && !(adopt && offer.force))) throw bad();
        verify();
        if (offer.force && !adopt) {
          checkBaseline = () => requireUnchangedBaseline(live, local, from);
          checkBaseline();
        }
        stage = await mkdtemp(join(dirname(resolve(sharedId)), '.ir-receive-'));
        const dir = stage,
          zip = join(dir, archive),
          folder = join(dir, 'snapshot');
        const f = await open(zip, 'wx'),
          hash = createHash('sha256');
        const emitRecv = (stage: string, percent: number, detail?: string, done?: number, total?: number) => {
          onProgress?.({
            sharedId,
            stage,
            percent: Math.max(0, Math.min(100, Math.round(percent))),
            detail,
            done,
            total,
          });
        };
        emitRecv(t('正在下载快照…'), 5, `0.0 MB / ${formatMb(offer.size)}`, 0, offer.size);
        try {
          for (let offset = 0; offset < offer.size; offset += blockSize) {
            verify();
            const buf = await receiveBlock(read, first, offset, adopt, join(live, archive), local);
            hash.update(buf);
            await f.writeFile(buf);
            const downloaded = offset + buf.length;
            const ratio = offer.size > 0 ? Math.min(1, downloaded / offer.size) : 1;
            emitRecv(
              t('正在下载快照…'),
              5 + ratio * 55,
              `${formatMb(downloaded)} / ${formatMb(offer.size)}`,
              downloaded,
              offer.size,
            );
          }
        } finally {
          await f.close();
        }
        emitRecv(t('正在校验完整性…'), 62);
        if (hash.digest('hex') !== offer.digest) throw bad();
        verify();
        emitRecv(t('正在解压快照…'), 65);
        await unpackZipToDirectoryStream(zip, folder, undefined, p => {
          const ratio = p.totalBytes > 0 ? Math.min(1, p.doneBytes / p.totalBytes) : 1;
          emitRecv(
            t('正在解压快照…'),
            65 + ratio * 15,
            `${formatMb(p.doneBytes)} / ${formatMb(p.totalBytes)}`,
            p.doneBytes,
            p.totalBytes,
          );
        });
        let androidConverted = false;
        try {
          const metaText = await readFile(join(folder, 'manifest.json'), 'utf8');
          if (JSON.parse(metaText)?.format === 'kn-android-2') androidConverted = true;
        } catch {
          // 桌面快照不含 kn-android-2 标识
        }
        let relayOffer = offer;
        if (androidConverted) {
          const androidStage = join(dir, 'android-import');
          await extractAndroid(zip, androidStage);
          const libDir = join(androidStage, 'library');
          if (offer.force) resetForceConflicts(join(libDir, 'library.sqlite'));
          const repo = new Repository(libDir);
          try {
            new ContentJournal(repo).prepareFullSync();
          } finally {
            repo.close();
          }
          await rm(folder, { recursive: true, force: true });
          const snap = await writeSnapshot(libDir, dir, file => {
            prepareDistributedCopy(file);
            if (offer.force) stripLocalHistory(file);
          });
          await rm(zip, { force: true });
          await packDirectoryToZipStream(snap, zip);
          // 转换后的桌面包字节已变；上游确认仍对照手机原始摘要，转发只声明实际落盘的包。
          const digest = createHash('sha256');
          for await (const chunk of createReadStream(zip)) digest.update(chunk);
          relayOffer = { ...offer, size: (await lstat(zip)).size, digest: digest.digest('hex') };
          await rm(androidStage, { recursive: true, force: true }).catch(() => {});
          await validateSnapshot(snap);
          await unpackZipToDirectoryStream(zip, folder);
          await rm(snap, { recursive: true, force: true }).catch(() => {});
        }
        emitRecv(t('正在校验快照内容…'), 85);
        await validateSnapshot(folder);
        const latest = await read(0, undefined, adopt || undefined);
        if (!latest || JSON.stringify(latest.offer) !== JSON.stringify(offer)) throw bad();
        verify();
        emitRecv(t('正在替换资料库并通知设备…'), 92);
        const received = {
          offer: relayOffer,
          folder,
          zip,
          check: verify,
          ...(adopt && offer.force ? { adoptedFrom: from } : {}),
        };
        if (adopt) {
          firstScheduled = true;
          stage = undefined;
          try {
            await apply(sharedId, received);
            forked.delete(sharedId);
            return true;
          } finally {
            closeGuard();
            busy.delete(sharedId);
            await rm(dir, { recursive: true, force: true }).catch(() => {});
          }
        }
        // 必须退出当前同步回合后再停同步，否则停用过程会等待自身。
        setImmediate(
          () =>
            void apply(sharedId, received)
              .then(() => forked.delete(sharedId))
              .catch(report)
              .finally(async () => {
                closeGuard();
                busy.delete(sharedId);
                await rm(dir, { recursive: true, force: true }).catch(() => {});
              }),
        );
        firstScheduled = true;
        stage = undefined;
        return true;
      } finally {
        if (!firstScheduled) closeGuard();
        if (stage) await rm(stage, { recursive: true, force: true }).catch(() => {});
        if (!firstScheduled) busy.delete(sharedId);
      }
    },
  };
}
