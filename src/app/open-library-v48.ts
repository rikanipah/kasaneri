import { archiveRoot, storeVersion } from './archive-store';
import { prepareArchiveCopy } from '../data/backup-state';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
/** 候选启动入口。使用独立快照目录，避免被普通定期备份的轮换策略清除。 */
import { existsSync } from 'node:fs';
import { readSnapshotSchemaVersion } from './snapshot-schema';
import { mkdir, realpath } from 'node:fs/promises';
import { resolve, relative, sep, isAbsolute } from 'node:path';
import { openWithBackupV48 } from '../data/open-v48';
import { writeSnapshot, validateSnapshot } from './snapshot';

const opening = new Map<string, Promise<unknown>>();
export async function openLibraryV48(dir: string, backupRoot: string, now = Date.now(), trashDir?: string) {
  const path = await realpath(dir).catch(() => resolve(dir));
  const key = process.platform === 'win32' ? path.toLowerCase() : path;
  const prior = opening.get(key);
  const next = (prior ?? Promise.resolve()).then(() => openOnce(dir, backupRoot, now, trashDir));
  opening.set(key, next);
  try {
    return await next;
  } finally {
    if (opening.get(key) === next) opening.delete(key);
  }
}

function openOnce(dir: string, backupRoot: string, now: number, trashDir?: string) {
  return openWithBackupV48(
    dir,
    async () => {
      const relativeBackup = relative(resolve(dir), resolve(backupRoot));
      if (!isAbsolute(relativeBackup) && relativeBackup !== '..' && !relativeBackup.startsWith('..' + sep))
        throw Error('升级快照必须存放在资料库目录之外。');
      await mkdir(backupRoot, { recursive: true });
      const from = await realpath(dir);
      const to = await realpath(backupRoot);
      const path = relative(from, to);
      if (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
        throw Error('升级快照必须存放在资料库目录之外。');
      const snapshot = await writeSnapshot(from, to);
      await validateSnapshot(snapshot);
      if (readSnapshotSchemaVersion(resolve(from, 'library.sqlite')) > 0) {
        const stage = await mkdtemp(resolve(tmpdir(), 'kn-upgrade-version-'));
        try {
          const clean = await writeSnapshot(resolve(snapshot, 'library'), stage, prepareArchiveCopy);
          await storeVersion(archiveRoot(dir), clean, 'upgrade', '', Date.now());
        } finally {
          await rm(stage, { recursive: true, force: true });
        }
      }
      return snapshot;
    },
    now,
    trashDir,
  );
}

export async function prepareLibraryV48(dir: string, root: string, trashDir: string) {
  const file = resolve(dir, 'library.sqlite');
  if (existsSync(file) && readSnapshotSchemaVersion(file) === 48) return;
  const opened = await openLibraryV48(dir, root, Date.now(), trashDir);
  opened.repository.close();
}
