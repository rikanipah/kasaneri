import { recordForceHistory } from './force-history';
import { createArchive, unpackArchive } from './archives';
import type { BackupLocations } from './backup-extras';
/** 整库导入导出与窗口冻结、同步暂停、失败恢复。 */
import { dialog, ipcMain } from 'electron';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../core/i18n';
import type { ForceSyncProgress } from '../core/model';
import type { WindowHost } from './window-host';
import { distributeRestore, type ReceivedRestore } from './restore-distribution';
import { restoreSnapshot } from './snapshot';

export interface SnapshotIpcDeps {
  locations: () => BackupLocations;
  libraryDir: () => string;
  sharedId: () => string;
  windows: Pick<WindowHost, 'windowOf' | 'isWorkspaceWindow' | 'prepareSnapshotRestore'>;
  snapshot: {
    forceTargets: (shared: string) => { name: string; id: string; grant: string }[];
    deviceName?: () => string;
    withSnapshot: <T>(run: () => Promise<T>) => Promise<T>;
    exportSnapshot: (destination: string) => Promise<string>;
    pauseSync: () => Promise<void>;
    resumeSync: () => Promise<void>;
    isShuttingDown: () => boolean;
    setLibrarySwitching: (value: boolean) => void;
  };
  host: {
    stateDir?: string;
    closeDatabase: () => Promise<void>;
    bootDatabase: () => Promise<void>;
    writeLog: (context: string, error: unknown) => void;
    relaunch: () => void;
    onProgress?: (progress: ForceSyncProgress) => void;
  };
}

export function registerSnapshotIpc(groupedDeps: SnapshotIpcDeps) {
  const deps = {
    libraryDir: groupedDeps.libraryDir,
    ...groupedDeps.windows,
    ...groupedDeps.snapshot,
    ...groupedDeps.host,
  };
  ipcMain.handle('reading:snapshot:export', async (event, payload: unknown) => {
    const owner = deps.windowOf(event.sender);
    if (!owner || !deps.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const destination =
      typeof payload === 'string' && payload
        ? payload
        : (
            await dialog.showOpenDialog(owner, {
              title: t('选择快照保存位置'),
              properties: ['openDirectory', 'createDirectory'],
            })
          ).filePaths[0];
    if (!destination) return { ok: false, cancelled: true };
    return { ok: true, path: await deps.exportSnapshot(destination) };
  });
  async function restore(
    sender: Electron.WebContents,
    payload: unknown,
    received?: ReceivedRestore,
    extras = false,
    head?: { id: string; revision: string },
    confirmed?: string,
    extraParents?: string[],
  ) {
    const sharedId = groupedDeps.sharedId();
    if (received && received.offer.sharedId !== sharedId) throw Error(t('共享状态已改变，请刷新。'));
    const owner = deps.windowOf(sender);
    if (!owner || !deps.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const target = deps.libraryDir();
    const locations = groupedDeps.locations();
    const force = confirmed !== undefined || received?.offer.force === true;
    let backup: string | undefined;
    let initiatedAt: number | undefined;
    const record = (success: boolean) => {
      if (!force || !deps.stateDir) return;
      const device = (received ? received.offer.initiatorName : deps.deviceName?.()) || t('未知');
      const names = confirmed
        ? (JSON.parse(confirmed) as { name: string }[]).map(target => target.name).join('、')
        : '';
      recordForceHistory(deps.stateDir, sharedId, {
        at: initiatedAt ?? Date.now(),
        device,
        backup,
        ...(received?.offer.generation ? { decisionId: received.offer.generation } : {}),
        direction: received ? t('{0} → 本机', device) : t('本机 → {0}', names),
        result: success ? (received ? t('已覆盖本机') : t('已生成强制同步基准')) : t('强制同步失败。'),
      });
    };
    let navigated = false;
    const invalidate = () => {
      navigated = true;
    };
    const assertTarget = () => {
      if (navigated || deps.isShuttingDown() || deps.libraryDir() !== target || groupedDeps.sharedId() !== sharedId)
        throw Error(t('资料库正在关闭或重启。'));
    };
    sender.on('did-start-loading', invalidate);
    let cancel: (() => void) | undefined;
    let restored = false;
    try {
      const source =
        typeof payload === 'string' && payload
          ? payload
          : (
              await dialog.showOpenDialog(owner, {
                title: t('选择快照文件夹（含 manifest.json）'),
                properties: ['openDirectory'],
              })
            ).filePaths[0];
      if (!source) return { ok: false, cancelled: true };
      assertTarget();
      if (deps.windowOf(sender) !== owner) throw Error(t('无效请求。'));
      // 不在快照队列内等窗口保存；窗口可能已有一个需要该队列的任务。
      const lease = await deps.prepareSnapshotRestore(owner);
      cancel = lease.cancel;
      return await deps.withSnapshot(async () => {
        assertTarget();
        lease.assertValid();
        let closing = false;
        try {
          received?.check();
          if (confirmed !== undefined && JSON.stringify(deps.forceTargets(sharedId)) !== confirmed)
            throw Error(t('共享状态已改变，请刷新。'));
          await deps.pauseSync();
          assertTarget();
          lease.assertValid();
          if (confirmed !== undefined) {
            deps.onProgress?.({ sharedId, stage: t('操作前自动存档…'), percent: 10 });
            deps.setLibrarySwitching(true);
            closing = true;
            await deps.closeDatabase();
            const check = () => {
              assertTarget();
              lease.assertValid();
              if (JSON.stringify(deps.forceTargets(sharedId)) !== confirmed) throw Error(t('共享状态已改变，请刷新。'));
            };
            const archive = await createArchive(target, 'force', locations, check);
            backup = archive.id;
            deps.onProgress?.({ sharedId, stage: t('正在准备分发快照…'), percent: 25 });
            await unpackArchive(target, archive.id, async folder => {
              check();
              initiatedAt = Date.now();
              await restoreSnapshot(
                folder,
                target,
                async () => {
                  check();
                  deps.onProgress?.({ sharedId, stage: t('正在替换资料库并通知设备…'), percent: 92 });
                  return archive;
                },
                distributeRestore(sharedId, undefined, {
                  initiatorName: deps.deviceName?.(),
                  createdAt: initiatedAt,
                  extraParents,
                  onProgress: deps.onProgress,
                }),
                locations,
                archive,
                true,
              );
            });
            deps.onProgress?.({ sharedId, stage: t('正在替换资料库并通知设备…'), percent: 100 });
          } else
            await restoreSnapshot(
              source,
              target,
              async () => {
                assertTarget();
                lease.assertValid();
                deps.onProgress?.({ sharedId, stage: t('操作前自动存档…'), percent: 90 });
                deps.setLibrarySwitching(true);
                closing = true;
                await deps.closeDatabase();
                assertTarget();
                lease.assertValid();
                const saved = await createArchive(target, force ? 'force' : 'restore', locations);
                backup = saved.id;
                assertTarget();
                lease.assertValid();
                deps.onProgress?.({ sharedId, stage: t('正在替换资料库并通知设备…'), percent: 96 });
                return saved;
              },
              distributeRestore(sharedId, received),
              extras ? { ...locations, consumeUnpackedTrash: true } : force ? locations : undefined,
              head,
              force,
            );
          if (received) deps.onProgress?.({ sharedId, stage: t('正在替换资料库并通知设备…'), percent: 100 });
          restored = true;
          record(true);
        } catch (error) {
          record(false);
          if (closing && !deps.isShuttingDown() && existsSync(join(target, 'library.sqlite'))) {
            try {
              await deps.bootDatabase();
              deps.setLibrarySwitching(false);
            } catch (reason) {
              deps.writeLog(t('重新打开原资料库'), reason);
              throw Error(t('导入失败，原资料库已保留。请重启程序。'), { cause: error });
            }
          }
          if (!deps.isShuttingDown() && (!closing || existsSync(join(target, 'library.sqlite'))))
            await deps.resumeSync();
          throw error;
        }
        // 成功后旧窗口仍冻结，直到正常重启；恢复不走切库的关闭副窗／重载路径。
        if (!deps.isShuttingDown()) {
          deps.relaunch();
        }
        return { ok: true };
      });
    } finally {
      if (!restored) cancel?.();
      sender.off('did-start-loading', invalidate);
    }
  }
  ipcMain.handle('reading:force-sync', async event => {
    const owner = deps.windowOf(event.sender);
    if (!owner || !deps.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const shared = groupedDeps.sharedId();
    const targets = deps.forceTargets(shared);
    if (!targets.length) throw Error(t('当前库没有已接受共享的设备。'));
    const result = await dialog.showMessageBox(owner, {
      type: 'warning',
      message: t('以此端为准强制同步各端'),
      detail:
        deps.libraryDir() +
        '\n' +
        targets.map(row => row.name).join('、') +
        '\n\n' +
        t(
          '本机当前生效的卡片、排程和附件将覆盖其他共享端的独有改动。各端覆盖前先自动存档，清除待处理冲突。普通同步保持暂停，恢复同步后传递。本机将重启。',
        ),
      buttons: [t('取消'), t('确认以本机覆盖')],
      cancelId: 0,
      defaultId: 0,
    });
    if (result.response !== 1) return false;
    if (groupedDeps.sharedId() !== shared || deps.windowOf(event.sender) !== owner) throw Error(t('资料库正在切换。'));
    return (await restore(event.sender, 'force', undefined, false, undefined, JSON.stringify(targets))).ok;
  });
  ipcMain.handle('reading:snapshot:import', (event, payload: unknown) => {
    if (typeof payload !== 'string' || !payload.startsWith('archive:')) return restore(event.sender, payload);
    const owner = deps.windowOf(event.sender);
    if (!owner || !deps.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const dir = deps.libraryDir();
    return unpackArchive(dir, payload.slice(8), async (path, extras, version) => {
      if (dir !== deps.libraryDir()) throw Error(t('资料库正在切换。'));
      return restore(event.sender, path, undefined, extras, version);
    });
  });
  return {
    applyReceived: (owner: Electron.BrowserWindow, received: ReceivedRestore) =>
      restore(owner.webContents, received.folder, received),
    executeForce: async (owner: Electron.BrowserWindow, extraParents?: string[]) => {
      const shared = groupedDeps.sharedId();
      const targets = deps.forceTargets(shared);
      if (!targets.length) throw Error(t('当前库没有已接受共享的设备。'));
      return (
        await restore(owner.webContents, 'force', undefined, false, undefined, JSON.stringify(targets), extraParents)
      ).ok;
    },
  };
}
