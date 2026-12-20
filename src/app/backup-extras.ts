/** 只复制归属本库的回收站附件和冲突记录，不能随包带出同步连接或设备配置。 */
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { copyFile, lstat, mkdir, opendir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { t } from '../core/i18n';
import type { LibraryEntry } from '../core/model';

export interface BackupLocations {
  trash: string;
  conflicts: string;
  journal?: string;
}

export function backupLocations(entry: LibraryEntry, stateDir: string, dataDir: string, trash: string) {
  const base =
    entry.layout === 'named' && entry.path
      ? join(entry.path, 'sync')
      : entry.id === 'default'
        ? dataDir
        : join(stateDir, 'libraries', entry.id);
  return { trash, conflicts: join(base, 'conflicts'), journal: join(stateDir, 'pending-backups') };
}

export function packageLocations(root: string): BackupLocations {
  return { trash: join(root, 'trash'), conflicts: join(root, 'sync', 'conflicts') };
}

async function present(file: string, directory: boolean) {
  try {
    const info = await lstat(file);
    if (directory ? !info.isDirectory() : !info.isFile()) throw Error(t('附件路径无效。'));
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function transfer(from: string, to?: string) {
  if (!(await present(from, false))) throw Error(t('资料库完整性校验失败。'));
  if (to) {
    await mkdir(dirname(to), { recursive: true });
    await copyFile(from, to);
  }
}

async function transferTrash(source: string, target?: string) {
  if (!(await present(source, true))) return 0;
  const folder = join(source, 'assets');
  if (!(await present(folder, true))) return 0;
  const file = join(folder, 'manifest.json');
  if (await present(join(folder, 'pending.json'), false)) throw Error(t('附件回收站清单无效。'));
  if (!(await present(file, false))) return 0;
  const out = target ? join(target, 'assets') : undefined;
  await transfer(file, out && join(out, 'manifest.json'));
  const entries = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(entries)) throw Error(t('附件回收站清单无效。'));
  for (const item of entries) {
    const name = item?.trashName;
    if (
      typeof name !== 'string' ||
      !name ||
      /[\\/:*?"<>|]|[. ]$/.test(name) ||
      name === 'manifest.json' ||
      name === 'pending.json'
    )
      throw Error(t('附件回收站清单无效。'));
    const path = join(folder, name);
    await transfer(path, out && join(out, name));
    if ((await lstat(path)).size !== item.size) throw Error(t('附件回收站清单无效。'));
    if (/^[a-f0-9]{64}$/i.test(item.id)) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path)) hash.update(chunk);
      if (hash.digest('hex') !== item.id.toLowerCase()) throw Error(t('附件 SHA-256 校验失败。'));
    }
  }
  return entries.length + 1;
}

export async function transferBackupExtras(source: BackupLocations, target?: BackupLocations) {
  let count = await transferTrash(source.trash, target?.trash);
  if (!(await present(source.conflicts, true))) return count;
  for (const sub of ['', 'resolved']) {
    const folder = join(source.conflicts, sub);
    if (!(await present(folder, true))) continue;
    for await (const entry of await opendir(folder)) {
      const name = entry.name;
      if (!(sub === '' && name === 'content-history.jsonl') && !/^[0-9TZ-]+_[a-f0-9]{20}\.json$/.test(name)) continue;
      await transfer(join(folder, name), target && join(target.conflicts, sub, name));
      count++;
    }
  }
  return count;
}
