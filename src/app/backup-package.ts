/** 快照和压缩包都在目标磁盘暂存，重新解包校验通过后一次发布。 */
import { rustSync } from '../sync/rust-sync-client';
import { archivePolicy } from '../data/archive-revision';
import { archiveRoot, transferVersions } from './archive-store';
import { serializeArchive } from './archives';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, opendir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { type BackupLocations, packageLocations, transferBackupExtras } from './backup-extras';
import { t } from '../core/i18n';
import { prepareBackupCopy, withBackupLock } from '../data/backup-state';
import { exportRetainedSnapshots, importRetainedSnapshots } from './retained-snapshots';
import { validateSnapshot, writeSnapshot } from './snapshot';
import { packDirectoryToZipStream, unpackZipToDirectoryStream } from './zip-stream';

const prefix = '.kn-backup-';
const marker = 'owner.json';

async function sweepInterrupted(folder: string, journal: string) {
  await mkdir(journal, { recursive: true });
  for await (const entry of await opendir(journal)) {
    if (!entry.isFile() || !/^\.kn-backup-[0-9a-f-]{36}$/.test(entry.name)) continue;
    const path = join(folder, entry.name);
    try {
      const record = join(journal, entry.name);
      const known = JSON.parse(await readFile(record, 'utf8'));
      if (known.folder !== folder) continue;
      const file = join(path, marker);
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size > 1024) continue;
      const owner = JSON.parse(await readFile(file, 'utf8'));
      const info = await lstat(path, { bigint: true });
      if (
        owner.dir !== entry.name ||
        !known.token ||
        owner.token !== known.token ||
        !info.isDirectory() ||
        owner.ino !== String(info.ino) ||
        owner.dev !== String(info.dev)
      )
        continue;
      if (!Number.isSafeInteger(owner.pid) || owner.pid <= 0) continue;
      try {
        process.kill(owner.pid, 0);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') continue;
      }
      await rm(path, { recursive: true, force: true });
      await rm(record, { force: true });
    } catch {
      // 无法确认归属或占用时保留原目录。
    }
  }
}

export async function backupDestination(library: string, destination: string, locations: BackupLocations) {
  const folder = await realpath(destination);
  for (const base of [
    await realpath(library),
    archiveRoot(library),
    locations.trash,
    locations.conflicts,
    locations.journal,
  ]) {
    if (!base) continue;
    const rel = relative(base, folder);
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep))
      throw Error(t('请在当前资料库之外选择导出文件夹。'));
  }
  return folder;
}

export async function writeBackupPackage(
  library: string,
  name: string,
  destination: string,
  check: () => void,
  locations: BackupLocations = packageLocations(dirname(library)),
  phase?: (stage: 'pack' | 'publish') => void,
) {
  const folder = await backupDestination(library, destination, locations);
  if (locations.journal) await sweepInterrupted(folder, locations.journal);
  const id = randomUUID();
  const dir = prefix + id;
  const stage = join(folder, dir);
  const record = locations.journal && join(locations.journal, dir);
  let recorded = false;
  let published = false;
  check();
  await mkdir(stage);
  let outcome: { ok: true; value: string } | { ok: false; error: unknown };
  try {
    const identity = await lstat(stage, { bigint: true });
    const owner = { dir, token: randomUUID(), pid: process.pid, ino: String(identity.ino), dev: String(identity.dev) };
    await writeFile(join(stage, marker), JSON.stringify(owner), { flag: 'wx' });
    if (record) {
      await writeFile(record, JSON.stringify({ folder, token: owner.token }), { flag: 'wx' });
      recorded = true;
    }
    outcome = {
      ok: true,
      value: await serializeArchive(library, () =>
        withBackupLock(library, async () => {
          check();
          const at = Date.now();
          const exportedAt = new Date(at).toISOString();
          const snapshot = await writeSnapshot(
            library,
            stage,
            (db, history) => prepareBackupCopy(db, at, history),
            check,
          );
          check();
          const archiveHash = await transferVersions(
            archiveRoot(library),
            join(snapshot, 'archives'),
            0,
            undefined,
            at,
            archivePolicy(join(snapshot, 'library')),
          );
          check();
          const retainedCount = await exportRetainedSnapshots(library, snapshot);
          check();
          const extraFiles = await transferBackupExtras(locations, packageLocations(snapshot));
          const file = join(snapshot, 'manifest.json');
          const snapshotManifest = JSON.parse(await readFile(file, 'utf8'));
          const archive = join(stage, 'library.kn');
          // 旧版资料库沿用原格式导出；v48 打包失败时禁止降级重试。
          if (snapshotManifest.schemaVersion === 48) {
            check();
            phase?.('pack');
            rustSync.packKnBackup(snapshot, archive, name);
            await rm(snapshot, { recursive: true });
          } else {
            const manifest = {
              ...snapshotManifest,
              format: 'library-backup',
              libraryName: name,
              exportedAt,
              archiveHash,
              retainedCount,
              extraFiles,
            };
            await writeFile(file, JSON.stringify(manifest), 'utf8');
            check();
            phase?.('pack');
            await packDirectoryToZipStream(snapshot, archive);
            await rm(snapshot, { recursive: true });
            const verify = join(stage, 'verify');
            await mkdir(verify);
            await unpackZipToDirectoryStream(archive, verify);
            if ((await readFile(join(verify, 'manifest.json'), 'utf8')) !== JSON.stringify(manifest))
              throw Error(t('资料库完整性校验失败。'));
            await validateSnapshot(verify);
            await transferVersions(join(verify, 'archives'), undefined, 0, archiveHash);
            await importRetainedSnapshots({ rootDir: verify, retainedCount });
            if ((await transferBackupExtras(packageLocations(verify))) !== extraFiles)
              throw Error(t('资料库完整性校验失败。'));
          }
          const output = join(
            folder,
            name.replace(/[\\/:*?"<>|]/g, '_') + '-' + exportedAt.replace(/[:.]/g, '-') + '-' + id.slice(0, 8) + '.kn',
          );
          check();
          phase?.('publish');
          await rename(archive, output);
          published = true;
          return output;
        }),
      ),
    };
  } catch (error) {
    outcome = { ok: false, error };
  }
  try {
    await rm(stage, { recursive: true, force: true, maxRetries: 3 });
    if (recorded && record) await rm(record, { force: true });
  } catch {
    // 保留本机记录，下一次向同一目录备份时复核暂存目录归属。
    if (!published && phase) throw Error(t('备份已停止，临时文件清理结果待核实。'));
  }
  if (!outcome.ok) throw outcome.error;
  return outcome.value;
}
