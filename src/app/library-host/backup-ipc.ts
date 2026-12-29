import { archivePolicy } from '../../data/archive-revision';
import { archiveRoot, prune, retained, versions } from '../archive-store';
import { serializeArchive, createArchive, unpackArchive } from '../archives';
import { compareArchive } from '../../data/archive-compare';
/** 每个资料库独立记住整库包的目标目录。选择、窗口保存与写入期间均核对库身份。 */
import { stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { IpcMain, WebContents } from 'electron';
import { t } from '../../core/i18n';
import type { BackupState } from '../../core/model';
import { backupDestination, writeBackupPackage } from '../backup-package';
import type { BackupLocations } from '../backup-extras';
import type { WindowHost } from '../window-host';

interface BackupHost {
  windows: Pick<WindowHost, 'windowOf' | 'isWorkspaceWindow' | 'pickDirectory' | 'prepareSnapshotRestore'>;
  current(): { id: string; sharedId: string; name: string; library: string; locations: BackupLocations };
  call<T = unknown>(action: string, payload: unknown): Promise<T>;
  snapshot<T>(run: () => Promise<T>): Promise<T>;
  paused<T>(id: string, run: () => Promise<T>): Promise<T>;
}

async function available(folder: string) {
  if (!isAbsolute(folder)) return false;
  try {
    return (await stat(folder)).isDirectory();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

export function registerBackupIpc(ipc: Pick<IpcMain, 'handle'>, host: BackupHost) {
  const { windows } = host;
  let busy = false;
  let active: { sender: WebContents; id: string; cancel: () => boolean } | undefined;
  ipc.handle('backup:cancel', (event, id: unknown) => {
    if (!active || active.sender !== event.sender || active.id !== id) return false;
    return active.cancel();
  });

  function context(sender: WebContents) {
    const owner = windows.windowOf(sender);
    if (!owner || !windows.isWorkspaceWindow(owner)) throw Error(t('无效请求。'));
    const source = host.current();
    const check = () => {
      const current = host.current();
      if (
        current.id !== source.id ||
        current.sharedId !== source.sharedId ||
        current.library !== source.library ||
        owner.isDestroyed() ||
        sender.isDestroyed()
      )
        throw Error(t('资料库正在切换。'));
    };
    return { owner, source, check };
  }

  async function read(check: () => void): Promise<BackupState> {
    const saved = await host.call<{ folder?: string; lastAt?: number; path?: string } | null>('settingGet', {
      key: 'backupSettings',
    });
    check();
    const folder = typeof saved?.folder === 'string' ? saved.folder : '';
    const at = Number(saved?.lastAt) || 0;
    return {
      config: { folder, lastAt: at, enabled: false, intervalHours: 0, keepLast: 0 },
      status: { at, path: saved?.path ?? '', error: '' },
    };
  }

  async function execute(sender: WebContents, chooseOnly: boolean, taskId?: unknown) {
    const { owner, source, check } = context(sender);
    if (taskId !== undefined && (typeof taskId !== 'string' || !taskId || taskId.length > 128))
      throw Error(t('无效请求。'));
    if (busy) throw Error(t('正在备份…'));
    busy = true;
    try {
      const state = await read(check);
      let folder = state.config.folder;
      if (chooseOnly || !(await available(folder))) {
        check();
        const selected = await windows.pickDirectory(t('选择备份文件夹'), true);
        check();
        if (!selected) return { ...state, result: { ok: false, cancelled: true } };
        if (!(await available(selected))) throw Error(t('请先选择备份文件夹。'));
        await backupDestination(source.library, selected, source.locations);
        check();
        folder = selected;
        await host.call('settingSet', { key: 'backupSettings', value: { enabled: false, folder } });
        check();
        if (chooseOnly) return { ...(await read(check)), result: { ok: true } };
      }
      check();
      // 不持有快照队列等窗口回执，避免保存操作反向等待本次导出。
      const lease = await windows.prepareSnapshotRestore(owner, 'backup');
      try {
        const cancelled = Error(t('已取消'));
        let stopping = false;
        let canCancel = false;
        const valid = () => {
          check();
          lease.assertValid();
          if (stopping) throw cancelled;
        };
        const phase = (stage: 'copy' | 'pack' | 'publish') => {
          valid();
          canCancel = stage === 'copy';
          if (typeof taskId === 'string') sender.send('backup:phase', taskId, stage);
        };
        if (typeof taskId === 'string') {
          active = {
            sender,
            id: taskId,
            cancel: () => {
              if (!canCancel || stopping) return false;
              check();
              stopping = true;
              return true;
            },
          };
        }
        return await host.snapshot(async () => {
          valid();
          let path: string;
          try {
            phase('copy');
            valid();
            path = await host.paused(source.id, () =>
              writeBackupPackage(source.library, source.name, folder, valid, source.locations, phase),
            );
          } catch (error) {
            if (error !== cancelled) throw error;
            return { ...state, config: { ...state.config, folder }, result: { ok: false, cancelled: true } };
          }
          const at = Date.now();
          const next = { ...state.config, folder, lastAt: at };
          const status = { path, at, error: '' };
          // 文件已经发布。后续状态写入失败不能让用户误以为备份丢失。
          try {
            valid();
            await host.call('settingSet', {
              key: 'backupSettings',
              value: { enabled: false, folder, lastAt: at, path },
            });
          } catch (error) {
            status.error = error instanceof Error ? error.message : String(error);
          }
          return { config: next, status, result: { ok: true, path } };
        });
      } finally {
        lease.cancel();
      }
    } finally {
      active = undefined;
      busy = false;
    }
  }
  ipc.handle('archive:manage', async (event, action: unknown, id?: unknown, offset: unknown = 0, group?: unknown) => {
    const { owner, source, check } = context(event.sender);
    const dir = archiveRoot(source.library);
    if (action === 'compare' && typeof id === 'string' && typeof offset === 'number') {
      return host.snapshot(() =>
        unpackArchive(source.library, id, async path => {
          check();
          return compareArchive(source.library, join(path, 'library'), offset, group);
        }),
      );
    }
    if (action === 'manual') {
      const lease = await windows.prepareSnapshotRestore(owner, 'backup');
      try {
        await host.snapshot(() =>
          createArchive(source.library, 'manual', source.locations, () => {
            check();
            lease.assertValid();
          }),
        );
      } finally {
        lease.cancel();
      }
    } else if (action !== 'list' && !(action === 'delete' && typeof id === 'string')) throw Error(t('无效请求。'));
    return host.snapshot(() =>
      serializeArchive(source.library, async () => {
        check();
        const start = archivePolicy(source.library);
        const rows =
          action === 'delete'
            ? await prune(dir, Date.now(), String(id), start)
            : retained(await versions(dir), Date.now(), start);
        return rows.map(({ id, reason, at, parent }) => ({ id, reason, at, parent }));
      }),
    );
  });
  ipc.handle('backup:status', event => read(context(event.sender).check));
  ipc.handle('backup:choose', event => execute(event.sender, true));
  ipc.handle('backup:now', (event, taskId: unknown) => execute(event.sender, false, taskId));
}
