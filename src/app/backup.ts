/** 自动备份计时、保留策略和手动备份入口。 */

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import type { IpcMain, WebContents } from 'electron';
import { t } from '../core/i18n';
import type { BackupConfig, BackupState } from '../core/model';
import { type BackupIdentity, backupPartition, openPartition, retainBackup } from './backup-retention';

type BackupResult = { ok: true; path: string; pruned: number } | { ok: false; error: string };

export const defaultBackupConfig: BackupConfig = {
  enabled: true,
  folder: '',
  intervalHours: 24,
  lastAt: 0,
  keepLast: 0,
  keepDays: 7,
};

function validLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 3650;
}

interface BackupOptions {
  dataDir: string;
  libraryRoot?: () => string | undefined;
  libraryIdentity(): BackupIdentity | undefined;
  isOurWindow(sender: WebContents): boolean;
  call<T = unknown>(action: string, payload?: unknown): Promise<T>;
  chooseFolder(): Promise<string | undefined>;
  exportSnapshot(folder: string): Promise<string>;
}

interface BackupSession extends BackupState {
  defaultFolder: string;
  partition: string;
  ready: boolean;
  configuring?: boolean;
  running?: Promise<BackupResult>;
}

export function createBackupService(options: BackupOptions) {
  let active: BackupSession | undefined;
  let initialTimer: ReturnType<typeof setTimeout> | undefined;
  let intervalTimer: ReturnType<typeof setInterval> | undefined;

  // 同一资料库关闭再打开也是新会话，不能只凭路径或登记编号判断异步回调归属。
  function current(session = active) {
    if (!session?.ready || session !== active) throw Error(t('资料库正在切换。'));
    return session;
  }

  function stop() {
    clearTimeout(initialTimer);
    clearInterval(intervalTimer);
    const running = active?.running;
    active = undefined;
    return running;
  }

  async function loadSettings() {
    stop();
    const defaultFolder = join(options.libraryRoot?.() ?? options.dataDir, 'backups');
    const session: BackupSession = {
      defaultFolder,
      partition: backupPartition(options.libraryIdentity()),
      ready: false,
      config: { ...defaultBackupConfig, folder: defaultFolder },
      status: { at: 0, error: '', path: '' },
    };
    active = session;
    try {
      const saved = await options.call<Partial<BackupConfig> | null>('settingGet', { key: 'backupSettings' });
      if (active !== session) return;
      if (saved) {
        session.config = { ...session.config, ...saved, folder: saved.folder || defaultFolder };
        // 已有按份数保存的配置（含不清理）必须由用户主动切换。
        if ('keepLast' in saved && !('keepDays' in saved)) delete session.config.keepDays;
        if ('keepDays' in saved && !validLimit(saved.keepDays)) throw Error(t('无效请求。'));
      }
    } catch (error) {
      // 未能读取已有策略时，不准按默认值清理或回写；显式重新配置后才能启用。
      session.config = { ...defaultBackupConfig, enabled: false, keepLast: 0, keepDays: 0, folder: '' };
      session.status.error = error instanceof Error ? error.message : String(error);
    }
    if (session === active && session.config.folder) {
      try {
        await mkdir(session.config.folder, { recursive: true });
      } catch (error) {
        session.status.error = error instanceof Error ? error.message : String(error);
      }
    }
    session.ready = true;
  }

  async function saveSettings(session: BackupSession, config = session.config) {
    const { defaultFolder } = current(session);
    await options.call('settingSet', {
      key: 'backupSettings',
      value: { ...config, folder: config.folder === defaultFolder ? '' : config.folder },
    });
  }

  async function backup(session: BackupSession): Promise<BackupResult> {
    const config = session.config;
    if (!config.folder) return { ok: false, error: t('请先选择备份文件夹。') };
    try {
      const root = await openPartition(config.folder, session.partition);
      current(session);
      const path = await options.exportSnapshot(root);
      const pruned = await retainBackup(
        root,
        path,
        config,
        () => session === active && !session.configuring && session.config === config,
      );
      if (active === session && !session.configuring && session.config.folder === config.folder) {
        const at = Date.now();
        session.status = { at, error: '', path, pruned };
        session.config = { ...session.config, lastAt: at };
        await saveSettings(session);
      }
      return { ok: true, path, pruned };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      session.status = { ...session.status, error: message };
      return { ok: false, error: message };
    }
  }

  function runBackup(session: BackupSession) {
    session.running ??= backup(session).finally(() => {
      session.running = undefined;
    });
    return session.running;
  }

  function registerIpc(ipc: IpcMain) {
    const state = (session: BackupSession) => {
      const { config, status } = current(session);
      return { config, status };
    };
    const authorized = (sender: WebContents) => {
      if (!options.isOurWindow(sender)) throw Error(t('无效请求。'));
      return current();
    };
    ipc.handle('backup:status', event => state(authorized(event.sender)));
    ipc.handle('backup:configure', async (event, payload: unknown) => {
      const session = authorized(event.sender);
      const input = (payload || {}) as Partial<BackupConfig>;
      const keepDays =
        input.keepDays === undefined && input.keepLast === undefined ? session.config.keepDays : input.keepDays;
      if (keepDays !== undefined && !validLimit(keepDays)) throw Error(t('无效请求。'));
      if (session.configuring) throw Error(t('无效请求。'));
      const next = {
        enabled: !!input.enabled,
        folder: String(input.folder || session.config.folder || ''),
        intervalHours: Math.max(1, Math.min(720, Math.floor(Number(input.intervalHours) || 24))),
        ...(keepDays === undefined
          ? {
              keepLast: Math.max(0, Math.min(3650, Math.floor(Number(input.keepLast ?? session.config.keepLast) || 0))),
            }
          : { keepLast: 0, keepDays }),
        lastAt: Number(session.config.lastAt || 0),
      };
      // 设置写入失败或仍在写入时，不能按尚未生效的短期限删除备份。
      session.configuring = true;
      try {
        await saveSettings(session, next);
        current(session).config = next;
      } finally {
        session.configuring = false;
      }
      return state(session);
    });
    ipc.handle('backup:choose', async event => {
      const session = authorized(event.sender);
      const folder = await options.chooseFolder();
      if (folder) {
        current(session);
        if (session.configuring) throw Error(t('无效请求。'));
        session.config = { ...session.config, folder };
        await saveSettings(session);
      }
      return state(session);
    });
    ipc.handle('backup:now', async event => {
      const session = authorized(event.sender);
      const result = await runBackup(session);
      return { ...state(session), result };
    });
  }

  return {
    loadSettings,
    registerIpc,
    start() {
      const session = current();
      const tick = () => {
        const { config } = session;
        if (active !== session || !config.enabled || !config.folder) return;
        const interval = Math.max(1, Number(config.intervalHours) || 24) * 3600 * 1000;
        if (Date.now() - Number(config.lastAt || 0) >= interval) void runBackup(session);
      };
      clearTimeout(initialTimer);
      clearInterval(intervalTimer);
      initialTimer = setTimeout(tick, session.config.lastAt ? 45000 : 5000);
      intervalTimer = setInterval(tick, 15 * 60 * 1000);
    },
    stop,
  };
}
