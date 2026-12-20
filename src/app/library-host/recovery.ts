import { createArchive } from '../archives';
// 前台库经过窗口保存屏障，后台库先独占并关闭 Worker。两种入口都要求先备份。
import { app } from 'electron';
import { t } from '../../core/i18n';
import { checkedLibraryPaths, readLibraryRegistry } from '../libraries';
import { registerSnapshotIpc, type SnapshotIpcDeps } from '../snapshot-ipc';
import { createRestoreChannel, distributeRestore } from '../restore-distribution';
import { restoreSnapshot } from '../snapshot';
import { backupLocations } from '../backup-extras';
import type { WindowHost } from '../window-host';

type Options = SnapshotIpcDeps['snapshot'] &
  Omit<SnapshotIpcDeps['host'], 'relaunch'> & {
    stateDir: string;
    dataDir: () => string;
    libraryDir: () => string;
    pauseLibrary: (id: string) => Promise<void>;
    windows: WindowHost;
    withTarget: <T>(id: string, run: () => Promise<T>) => Promise<T>;
  };
export function registerRecovery(o: Options) {
  const registry = () => readLibraryRegistry(o.stateDir);
  const locations = (id: string) => {
    const r = registry();
    const entry = r.libraries.find(item => item.id === id);
    if (!entry) throw Error(t('资料库不存在。'));
    return backupLocations(entry, o.stateDir, o.dataDir(), checkedLibraryPaths(o.dataDir(), r, id).trashDir);
  };
  const current = () => {
    const r = registry();
    return r.libraries.find(e => e.id === r.activeId)!.sharedId;
  };
  const find = (sharedId: string) => {
    const r = registry(),
      entry = r.libraries.find(e => e.sharedId === sharedId);
    if (!entry || entry.syncEnabled === false || o.isShuttingDown()) throw Error(t('共享状态已改变，请刷新。'));
    return { id: entry.id, path: checkedLibraryPaths(o.dataDir(), r, entry.id).libraryDir };
  };
  const restore = registerSnapshotIpc({
    sharedId: current,
    locations: () => locations(registry().activeId),
    libraryDir: o.libraryDir,
    windows: {
      windowOf: o.windows.windowOf,
      isWorkspaceWindow: o.windows.isWorkspaceWindow,
      prepareSnapshotRestore: o.windows.prepareSnapshotRestore,
    },
    snapshot: {
      forceTargets: o.forceTargets,
      withSnapshot: o.withSnapshot,
      exportSnapshot: o.exportSnapshot,
      pauseSync: o.pauseSync,
      resumeSync: o.resumeSync,
      isShuttingDown: o.isShuttingDown,
      setLibrarySwitching: o.setLibrarySwitching,
    },
    host: {
      closeDatabase: o.closeDatabase,
      bootDatabase: o.bootDatabase,
      writeLog: o.writeLog,
      relaunch: () => {
        setTimeout(() => {
          app.relaunch();
          app.exit(0);
        }, 600);
      },
    },
  });
  return createRestoreChannel(
    sharedId => find(sharedId).path,
    async (sharedId, received) => {
      received.check();
      const { id, path } = find(sharedId);
      if (sharedId === current()) {
        const owner = o.windows.getMainWindow();
        if (!owner || owner.isDestroyed() || path !== o.libraryDir()) throw Error(t('资料库正在切换。'));
        await restore(owner, received);
      } else {
        await o.pauseLibrary(id);
        await o.withTarget(id, async () => {
          const verify = () => {
            if (sharedId === current() || find(sharedId).path !== path) throw Error(t('资料库正在切换。'));
          };
          verify();
          await restoreSnapshot(
            received.folder,
            path,
            async () => {
              verify();
              await createArchive(path, received.offer.force ? 'force' : 'restore', locations(id));
              verify();
            },
            distributeRestore(sharedId, received),
            received.offer.force ? locations(id) : undefined,
          );
        });
      }
    },
    error => o.writeLog('sync:restore', error),
    async sharedId => o.pauseLibrary(find(sharedId).id),
  );
}
