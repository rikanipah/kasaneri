/** 随整库包保存本库已有的回溯前快照。只接收有清单且完整校验通过的快照。 */
import { existsSync } from 'node:fs';
import { cp, lstat, mkdir, opendir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { t } from '../core/i18n';
import { isSnapshotName } from '../core/snapshot-retention';
import { prepareDistributedCopy } from '../data/snapshot-io';
import { validateSnapshot, writeSnapshot } from './snapshot';

async function* retained(dir: string) {
  if (!existsSync(dir)) return;
  if (!(await lstat(dir)).isDirectory()) throw Error(t('资料库完整性校验失败。'));
  for await (const entry of await opendir(dir)) {
    if (!isSnapshotName(entry.name)) continue;
    if (!entry.isDirectory()) throw Error(t('资料库完整性校验失败。'));
    const path = join(dir, entry.name);
    for (const name of ['manifest.json', 'library']) {
      if ((await lstat(join(path, name))).isSymbolicLink()) throw Error(t('资料库完整性校验失败。'));
    }
    yield { name: entry.name, path, library: await validateSnapshot(path) };
  }
}

export async function exportRetainedSnapshots(library: string, snapshot: string) {
  // 独立根目录之外的旧轮换备份和全局升级目录不属于该库。
  if (basename(library) !== 'library') return 0;
  let count = 0;
  const target = join(snapshot, 'pre-restore');
  for await (const version of retained(join(dirname(library), 'pre-restore'))) {
    const original = JSON.parse(await readFile(join(version.path, 'manifest.json'), 'utf8'));
    const copy = await writeSnapshot(version.library, target, prepareDistributedCopy);
    const file = join(copy, 'manifest.json');
    const manifest = JSON.parse(await readFile(file, 'utf8'));
    manifest.exportedAt = original.exportedAt;
    await writeFile(file, JSON.stringify(manifest), 'utf8');
    if (basename(copy) !== version.name) await rename(copy, join(target, version.name));
    count++;
  }
  return count;
}

export async function importRetainedSnapshots(extracted: { rootDir: string; retainedCount?: number }, root?: string) {
  if (extracted.retainedCount === undefined) return;
  let count = 0;
  for await (const version of retained(join(extracted.rootDir, 'pre-restore'))) {
    if (root) {
      const folder = join(root, 'pre-restore', version.name);
      await mkdir(folder, { recursive: true });
      await cp(version.path, folder, {
        recursive: true,
        filter: async path => {
          const stat = await lstat(path);
          if (!stat.isDirectory() && !stat.isFile()) throw Error(t('附件路径无效。'));
          return true;
        },
      });
      await validateSnapshot(folder);
    }
    count++;
  }
  if (count !== extracted.retainedCount) throw Error(t('资料库完整性校验失败。'));
}
