/** 每库独立记录日常存档时点，手动和操作前版本不参与按日合并。 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { t } from '../core/i18n';
import { archivePolicy, archiveRevision, setArchiveHead } from '../data/archive-revision';
import { withBackupLock } from '../data/backup-state';
import { prepareArchiveCopy } from '../data/backup-state';
import { archiveRoot, materialize, prune, storeVersion, type Version, type Reason } from './archive-store';
import { validateSnapshot, writeSnapshot } from './snapshot';
import { packageLocations, transferBackupExtras, type BackupLocations } from './backup-extras';

const queue = new Map<string, Promise<void>>();
export async function serializeArchive<T>(library: string, fn: () => Promise<T>) {
  const work = (queue.get(library) ?? Promise.resolve()).then(fn);
  const done = work.then(
    () => {},
    () => {},
  );
  queue.set(library, done);
  try {
    return await work;
  } finally {
    if (queue.get(library) === done) queue.delete(library);
  }
}

export async function createArchive(
  library: string,
  reason: Reason,
  locations?: BackupLocations,
  check = () => {},
  at = Date.now(),
) {
  return serializeArchive(library, async () => {
    check();
    const dir = archiveRoot(library);
    const stage = await mkdtemp(join(tmpdir(), 'kn-version-'));
    try {
      const { folder, revision, head } = await withBackupLock(library, async () => {
        const state = archiveRevision(library);
        const revision = state?.revision ?? '';
        const folder = await writeSnapshot(library, stage, prepareArchiveCopy);
        if (locations) await transferBackupExtras(locations, packageLocations(folder));
        return { folder, revision, head: state?.head?.id };
      });
      await validateSnapshot(folder);
      check();
      const v = await storeVersion(dir, folder, reason, revision, at, !!locations, head);
      setArchiveHead(join(library, 'library.sqlite'), v.id, revision);
      await prune(dir, at, undefined, archivePolicy(library));
      return v;
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  });
}

export async function unpackArchive<T>(
  library: string,
  id: string,
  use: (path: string, extras: boolean, version: Version) => Promise<T>,
) {
  const folder = await mkdtemp(join(tmpdir(), 'kn-version-read-'));
  try {
    const version = await serializeArchive(library, async () => {
      const dir = archiveRoot(library);
      return materialize(dir, id, folder, archivePolicy(library));
    });
    await validateSnapshot(folder);
    return await use(folder, version.extras === true, version);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

export function due(now: number, first: number, last: number) {
  return now - last >= 300000 || now - first >= 1800000;
}

export function watchArchives(
  library: string,
  log: (label: string, error: unknown) => void,
  locations?: BackupLocations,
) {
  let first = 0,
    stopped = false;
  let lastCheck = 0;
  let running = Promise.resolve();
  async function tick(close: boolean) {
    const now = Date.now();
    const dir = archiveRoot(library);
    const state = archiveRevision(library);
    if (now - lastCheck >= 3600000) {
      await serializeArchive(library, () => prune(dir, now, undefined, archivePolicy(library)));
      lastCheck = now;
    }
    if (!state) return;
    if (state.head?.revision === state.revision) {
      first = 0;
      return;
    }
    first ||= Math.min(now, state.changed);
    if (!close && !due(now, first, state.changed)) return;
    await createArchive(library, 'daily', locations);
    first = 0;
  }
  const run = (close: boolean) => {
    running = running.then(() => tick(close)).catch(error => log(t('日常自动存档'), error));
    return running;
  };
  const timer = setInterval(() => {
    if (!stopped) void run(false);
  }, 15000);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
    return run(true);
  };
}
