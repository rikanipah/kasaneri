/** 仅回溯本库存档中实际采集的冲突和附件回收站。数据库替换失败时按逆序还原。 */
import { existsSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { t } from '../core/i18n';
import { packageLocations, transferBackupExtras, type BackupLocations } from './backup-extras';

export async function replaceArchiveExtras(
  folder: string,
  live: BackupLocations,
  commit: () => Promise<void>,
  force = false,
  key: string = randomUUID(),
) {
  const source = packageLocations(folder);
  const stages: string[] = [];
  const markers: string[] = [];
  const undo: (() => Promise<void>)[] = [];
  async function stage(dest: string) {
    const parent = dirname(dest);
    await mkdir(parent, { recursive: true });
    if (!(await lstat(parent)).isDirectory()) throw Error(t('附件路径无效。'));
    const dir = await mkdtemp(join(parent, '.kn-restore-'));
    stages.push(dir);
    return dir;
  }
  async function swap(dest: string, prepared: string) {
    if (existsSync(dest)) {
      if (!(await lstat(dest)).isDirectory()) throw Error(t('附件路径无效。'));
      const prior = join(dirname(dest), '.kn-previous-' + key);
      await rename(dest, prior);
      undo.push(() => rename(prior, dest));
    }
    if (existsSync(prepared)) {
      const marker = '.kn-restore-' + key;
      await writeFile(join(prepared, marker), '', { flag: 'wx' });
      await rename(prepared, dest);
      markers.push(join(dest, marker));
      undo.push(() => rename(dest, prepared));
    }
  }
  try {
    const target = { trash: await stage(live.trash), conflicts: join(await stage(live.conflicts), 'conflicts') };
    if (!force) await transferBackupExtras(source, target);
    await mkdir(live.trash, { recursive: true });
    if (!(await lstat(live.trash)).isDirectory()) throw Error(t('附件路径无效。'));
    if (!force) await swap(join(live.trash, 'assets'), join(target.trash, 'assets'));
    await swap(live.conflicts, target.conflicts);
    await commit();
    for (const marker of markers) await rm(marker, { force: true }).catch(() => {});
  } catch (error) {
    const problems: unknown[] = [];
    for (const restore of undo.reverse())
      try {
        await restore();
      } catch (issue) {
        problems.push(issue);
      }
    if (problems.length) throw new AggregateError([error, ...problems], t('资料库完整性校验失败。'));
    throw error;
  } finally {
    for (const path of stages) await rm(path, { recursive: true, force: true }).catch(() => {});
  }
}
