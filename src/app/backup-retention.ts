/** 自动备份按本机登记与共享身份隔离，来源不明的快照不参与轮替。 */
import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { t } from '../core/i18n';
import type { BackupConfig, LibraryEntry } from '../core/model';
import { expiredSnapshots, isSnapshotName, snapshotsToPrune } from '../core/snapshot-retention';
import { validSharedId } from './library-identity';

export type BackupIdentity = Pick<LibraryEntry, 'id' | 'sharedId'>;

export function backupPartition(owner: BackupIdentity | undefined) {
  if (!owner?.id || !validSharedId(owner.sharedId)) throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  const token = createHash('sha256').update(owner.id).update('\0').update(owner.sharedId).digest('hex').slice(0, 32);
  return 'Kasaneri-' + token;
}

async function isDirectory(path: string) {
  return (await lstat(path)).isDirectory();
}

async function isFile(path: string) {
  return (await lstat(path)).isFile();
}

/** 保留用户选择的父目录。独立子目录避免枚举其他资料库和旧版未标归属的备份。 */
export async function openPartition(folder: string, partition: string) {
  const root = resolve(folder, partition);
  await mkdir(root, { recursive: true });
  if (!(await isDirectory(root))) throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  return root;
}

// 只认备份服务创建的完整目录，改名、手动导出或从其他库拷入的目录均不计数。
function marker(root: string, name: string) {
  const tag = createHash('sha256').update(basename(root)).update('\0').update(name).digest('hex').slice(0, 32);
  return join(root, name, '.kasaneri-backup-' + tag);
}

async function isOwned(root: string, name: string) {
  try {
    const path = join(root, name);
    return (
      (await isDirectory(path)) && (await isFile(marker(root, name))) && (await isFile(join(path, 'manifest.json')))
    );
  } catch {
    return false;
  }
}

export async function retainBackup(
  root: string,
  path: string,
  { keepDays, keepLast }: Pick<BackupConfig, 'keepDays' | 'keepLast'>,
  current: () => boolean,
): Promise<number> {
  const name = basename(path);
  if (
    dirname(resolve(path)) !== root ||
    !isSnapshotName(name) ||
    !(await isDirectory(path)) ||
    !(await isFile(join(path, 'manifest.json')))
  )
    throw Error(t('资料库身份不一致，请检查原目录和副本。'));
  await writeFile(marker(root, name), '', { flag: 'wx' });
  if (!((keepDays ?? keepLast) > 0) || !current()) return 0;
  const names = (await readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && isSnapshotName(entry.name))
    .map(entry => entry.name);
  if (keepDays === undefined && names.length <= keepLast) return 0;

  const owned: string[] = [];
  for (let index = 0; index < names.length; index += 16) {
    if (!current()) return 0;
    const batch = names.slice(index, index + 16);
    const valid = await Promise.all(batch.map(candidate => isOwned(root, candidate)));
    owned.push(...batch.filter((_, i) => valid[i]));
  }
  const expired = keepDays === undefined ? snapshotsToPrune(owned, keepLast) : expiredSnapshots(owned, name, keepDays);
  if (!owned.includes(name) || expired.includes(name)) return 0;
  let pruned = 0;
  for (const candidate of expired) {
    const target = resolve(root, candidate);
    if (dirname(target) !== root || !(await isDirectory(root)) || !(await isOwned(root, candidate)) || !current())
      break;
    await rm(target, { recursive: true });
    pruned++;
  }
  return pruned;
}
