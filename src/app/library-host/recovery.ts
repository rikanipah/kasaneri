import { includeForceOrigin, readForceHistory, recordForceHistory } from '../force-history';
import { localRevisionToken } from '../../data/archive-revision';
import { createArchive } from '../archives';
// 前台库经过窗口保存屏障，后台库先独占并关闭 Worker。两种入口都要求先备份。
import { app, ipcMain } from 'electron';
import { t } from '../../core/i18n';
import { checkedLibraryPaths, readLibraryRegistry } from '../libraries';
import { registerSnapshotIpc, type SnapshotIpcDeps } from '../snapshot-ipc';
import { createRestoreChannel, distributeRestore, readRestoreOffer } from '../restore-distribution';
import { restoreSnapshot } from '../snapshot';
import { backupLocations } from '../backup-extras';
import type { ForceAdoptConfirmation, ForceInspection } from '../../core/model';
import type { WindowHost } from '../window-host';

type Options = SnapshotIpcDeps['snapshot'] &
  Omit<SnapshotIpcDeps['host'], 'relaunch'> & {
    stateDir: string;
    dataDir: () => string;
    libraryDir: () => string;
    pauseLibrary: (id: string) => Promise<void>;
    inspectForceSync?: (sharedId: string) => Promise<unknown>;
    adoptForceSync?: (sharedId: string, confirmation?: string | ForceAdoptConfirmation) => Promise<boolean>;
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
  const { applyReceived: restore, executeForce } = registerSnapshotIpc({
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
      deviceName: o.deviceName,
      withSnapshot: o.withSnapshot,
      exportSnapshot: o.exportSnapshot,
      pauseSync: o.pauseSync,
      resumeSync: o.resumeSync,
      isShuttingDown: o.isShuttingDown,
      setLibrarySwitching: o.setLibrarySwitching,
    },
    host: {
      stateDir: o.stateDir,
      closeDatabase: o.closeDatabase,
      bootDatabase: o.bootDatabase,
      writeLog: o.writeLog,
      onProgress: progress => o.windows.sendSyncWindow('sync:force-progress', progress),
      relaunch: () => {
        setTimeout(() => {
          app.relaunch();
          app.exit(0);
        }, 600);
      },
    },
  });
  ipcMain.handle('sync:force-inspect', async (event, sharedId: unknown) => {
    if (!o.windows.isSyncWindow(event.sender) || typeof sharedId !== 'string') throw Error(t('无效请求。'));
    if (!o.inspectForceSync) throw Error(t('同步状态不可用'));
    const dir = o.libraryDir();
    if (sharedId !== current()) throw Error(t('资料库正在切换。'));
    let info: ForceInspection;
    try {
      info = (await o.inspectForceSync(sharedId)) as ForceInspection;
    } catch (error) {
      // 远端不可核实时仍可查看本机历史，禁止用不完整的候选进行确认。
      info = { targets: [], globalPaused: true, inspectionError: error instanceof Error && error.message || t('同步状态不可用') };
    }
    if (sharedId !== current()) throw Error(t('资料库正在切换。'));
    const binding = { ...(info.binding ?? { sharedId, localGen: null, targets: [] }), localRevision: localRevisionToken(o.libraryDir()) };
    const history = readForceHistory(o.stateDir, sharedId);
    // 旧版没有历史台账，只能确认现存基准的发起事实，不能推断哪台设备已接受。
    const offer = await readRestoreOffer(o.libraryDir(), sharedId).catch(() => undefined);
    if (dir !== o.libraryDir() || sharedId !== current()) throw Error(t('资料库正在切换。'));
    const rows = includeForceOrigin(history, offer, t('基准发起记录'), t('已生成强制同步基准'));
    return Object.assign({}, info, { binding, history: rows });
  });
  ipcMain.handle('sync:force-execute', async (event, sharedId: unknown, overrideGenerations?: unknown) => {
    if (!o.windows.isSyncWindow(event.sender) || typeof sharedId !== 'string') throw Error(t('无效请求。'));
    if (sharedId !== current()) throw Error(t('仅支持对当前打开的资料库执行强制同步。'));
    const owner = o.windows.getMainWindow();
    if (!owner || owner.isDestroyed()) throw Error(t('资料库暂不可用。'));
    const extras = Array.isArray(overrideGenerations)
      ? overrideGenerations.filter((v): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v))
      : undefined;
    return executeForce(owner, extras);
  });
  ipcMain.handle('sync:force-adopt', async (event, sharedId: unknown, confirmation?: unknown) => {
    if (!o.windows.isSyncWindow(event.sender) || typeof sharedId !== 'string') throw Error(t('无效请求。'));
    if (!o.adoptForceSync) throw Error(t('同步状态不可用'));
    const selected =
      typeof confirmation === 'string'
        ? confirmation
        : confirmation && typeof confirmation === 'object'
          ? (confirmation as ForceAdoptConfirmation)
          : undefined;
    if (sharedId !== current()) throw Error(t('仅支持对当前打开的资料库执行强制同步。'));
    if (selected && typeof selected === 'object') {
      const seen = selected as { localRevision?: unknown };
      if (typeof seen.localRevision !== 'string' || seen.localRevision !== localRevisionToken(o.libraryDir()))
        throw Error(t('所选基准已变化，请重新核对。'));
    }
    return o.adoptForceSync(sharedId, selected);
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
          let backup: string | undefined;
          await restoreSnapshot(
            received.folder,
            path,
            async () => {
              verify();
              const saved = await createArchive(path, received.offer.force ? 'force' : 'restore', locations(id));
              verify();
              backup = saved.id;
              return saved;
            },
            distributeRestore(sharedId, received),
            received.offer.force ? locations(id) : undefined,
          );
          if (received.offer.force) {
            const device = received.offer.initiatorName || t('未知');
            recordForceHistory(o.stateDir, sharedId, {
              at: Date.now(),
              device,
              backup,
              decisionId: received.offer.generation,
              direction: t('{0} → 本机', device),
              result: t('已覆盖本机'),
            });
          }
        });
      }
    },
    error => o.writeLog('sync:restore', error),
    async sharedId => o.pauseLibrary(find(sharedId).id),
    progress => o.windows.sendSyncWindow('sync:force-progress', progress),
  );
}
