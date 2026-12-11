/** 同步服务的 IPC 通道注册（配置、手动同步、冲突处理、连接测试与状态查询）。 */
import type { IpcMain, WebContents } from 'electron';
import { readdirSync, readFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { t } from '../core/i18n';
import type { SyncConflictItem } from '../core/model';
import type { SettingsConflict, SettingsSnapshot } from '../settings/sync';
import type { StoredScheduleConflict } from './conflict-store';
import { isVersionId } from './content-versions';
import { localAddresses, normalizePeers, syncPeerPost, type SyncPeer } from './peers';
import { SYNC_CLOCK_TOLERANCE_MS } from './request-auth';
import { isConflictFile } from './resolve-conflict';

export interface SyncConfigState {
  enabled: boolean;
  startEnabled: boolean;
  port: number;
  peers: SyncPeer[];
}

export interface SyncIpcContext {
  contentSync?: boolean;
  conflictsDir: string;
  syncDeviceId: string;
  syncStatus: any;
  call: <T = any>(action: string, payload?: unknown) => Promise<T>;
  waitForDatabase: () => Promise<void>;
  isDatabaseRunning: () => boolean;
  isLibrarySyncEnabled?: () => boolean;
  isMainWindow: (sender: WebContents) => boolean;
  canHandleConflicts: (sender: WebContents) => boolean;
  isEditingElsewhere: (sender: WebContents, nodeId: string) => boolean;
  getConfig: () => SyncConfigState;
  setConfig: (next: SyncConfigState) => void;
  getPassphrase: () => string;
  setPassphrase: (next: string) => void;
  getDeviceName: () => string;
  setDeviceName: (next: string) => void;
  isServerListening: () => boolean;
  abortAndWaitCycle: () => Promise<void>;
  startSyncServer: () => Promise<void>;
  syncDiscoveryLifecycle: () => void;
  scheduleSync: (nudgeAfter?: boolean) => void;
  runSyncCycle: () => Promise<void>;
  nudgePeersToPull: () => Promise<void>;
  clearPeerBackoff: () => void;
  listScheduleConflicts: () => Promise<any[]>;
  readScheduleConflict: (file: string) => Promise<any>;
  archiveConflict: (file: string, reason: string) => Promise<void>;
  readContentHistory: () => any[];
  appendContentHistory: (entry: any) => Promise<void>;
  refreshPendingCounts: () => Promise<void>;
  failureState: () => any;
  isChangePushBusy: () => boolean;
}

export function registerSyncIpc(ipcMain: Pick<IpcMain, 'handle'>, ctx: SyncIpcContext): void {
  let configurationQueue = Promise.resolve();

  const state = async (light = false) => {
    let settingsConflicts = Number(ctx.syncStatus.settingsConflicts) || 0;
    try {
      if (!light && ctx.isDatabaseRunning()) {
        settingsConflicts = (await ctx.call<SettingsConflict[]>('syncSettingsConflicts')).length;
        ctx.syncStatus.settingsConflicts = settingsConflicts;
      }
    } catch {
      // 数据库尚未就绪或已关闭时保留上次计数
    }
    const cfg = ctx.getConfig();
    return {
      status: {
        ...ctx.syncStatus,
        conflicts: light ? Number(ctx.syncStatus.conflicts) || 0 : (await ctx.listScheduleConflicts()).length,
        contentConflicts: Number(ctx.syncStatus.contentConflicts) || 0,
        settingsConflicts,
        pendingPush: ctx.isChangePushBusy(),
        failures: ctx.failureState(),
      },
      config: cfg,
      deviceId: ctx.syncDeviceId,
      deviceName: ctx.getDeviceName(),
      hasPassphrase: Boolean(ctx.getPassphrase()),
      librarySyncEnabled: ctx.isLibrarySyncEnabled ? ctx.isLibrarySyncEnabled() : true,
      addresses: localAddresses(),
      port: cfg.port,
      settingsConflicts,
    };
  };

  ipcMain.handle('sync:configure', async (event, payload: unknown) => {
    if (!ctx.isMainWindow(event.sender)) throw Error(t('无效请求。'));
    const input = (payload || {}) as {
      enabled?: unknown;
      startEnabled?: unknown;
      port?: unknown;
      peers?: unknown;
      passphrase?: unknown;
      name?: unknown;
    };
    const update = configurationQueue.then(async () => {
      if (!ctx.isDatabaseRunning()) throw Error(t('资料库暂不可用。'));
      await ctx.waitForDatabase();
      const prevConfig = ctx.getConfig();
      const prevPassphrase = ctx.getPassphrase();
      const config: SyncConfigState = {
        enabled: typeof input.enabled === 'boolean' ? input.enabled : prevConfig.enabled,
        startEnabled: typeof input.startEnabled === 'boolean' ? input.startEnabled : prevConfig.startEnabled,
        port:
          input.port === undefined
            ? prevConfig.port
            : Math.max(1024, Math.min(65535, Math.floor(Number(input.port) || 38641))),
        peers: input.peers === undefined ? prevConfig.peers : normalizePeers(input.peers),
      };
      const passphrase = typeof input.passphrase === 'string' ? input.passphrase : prevPassphrase;
      const name = typeof input.name === 'string' ? input.name.trim().slice(0, 80) || hostname() : ctx.getDeviceName();
      await ctx.call('syncSaveSettings', {
        config,
        secret: { pass: Buffer.from(passphrase, 'utf8').toString('base64') },
        name,
      });
      const changedSecret = passphrase !== prevPassphrase;
      const changedPeers = JSON.stringify(config.peers) !== JSON.stringify(prevConfig.peers);
      const restart =
        config.enabled !== prevConfig.enabled ||
        config.port !== prevConfig.port ||
        changedSecret ||
        (config.enabled && !ctx.isServerListening());
      ctx.setConfig(config);
      ctx.setPassphrase(passphrase);
      ctx.setDeviceName(name);

      const live = new Set(config.peers.map(peer => peer.address));
      for (const address of Object.keys(ctx.syncStatus.peerVersions))
        if (!live.has(address)) delete ctx.syncStatus.peerVersions[address];
      for (const address of Object.keys(ctx.syncStatus.peerBuilds))
        if (!live.has(address)) delete ctx.syncStatus.peerBuilds[address];
      if (restart || changedPeers) {
        await ctx.abortAndWaitCycle();
        ctx.syncStatus.connected = false;
        ctx.syncStatus.error = '';
        if (restart) await ctx.startSyncServer();
        ctx.syncDiscoveryLifecycle();
        if (config.enabled) ctx.scheduleSync();
      } else {
        ctx.syncDiscoveryLifecycle();
      }
      return state();
    });
    configurationQueue = update.then(
      () => {},
      () => {},
    );
    return update;
  });

  ipcMain.handle('sync:now', async event => {
    if (!ctx.isMainWindow(event.sender)) throw Error(t('无效请求。'));
    ctx.clearPeerBackoff();
    await ctx.runSyncCycle();
    await ctx.nudgePeersToPull();
    return state();
  });

  ipcMain.handle('sync:full-content', async event => {
    if (!ctx.isMainWindow(event.sender)) throw Error(t('无效请求。'));
    if (!ctx.contentSync) throw Error(t('卡片内容同步未启用。'));
    await ctx.waitForDatabase();
    const prepared = await ctx.call<{ queued: number; captured: number }>('syncContentPrepareFull');
    const cfg = ctx.getConfig();
    if (cfg.enabled && cfg.peers.length) {
      ctx.clearPeerBackoff();
      await ctx.runSyncCycle();
      await ctx.nudgePeersToPull();
    }
    return { ...(await state()), prepared };
  });

  ipcMain.handle('sync:conflicts', async event => {
    if (!ctx.canHandleConflicts(event.sender)) throw Error(t('无效请求。'));
    const items = await ctx.listScheduleConflicts();
    if (ctx.contentSync) {
      const contentItems = await ctx.call<SyncConflictItem[]>('syncContentConflicts');
      ctx.syncStatus.contentConflicts = contentItems.filter(item => item.kind === 'content').length;
      items.push(...contentItems);
    }
    return { count: new Set(items.map(item => item.nodeId)).size, items };
  });

  ipcMain.handle('sync:conflict-history', async event => {
    if (!ctx.canHandleConflicts(event.sender)) throw Error(t('无效请求。'));
    const content = ctx.readContentHistory();
    const schedule: Array<{ file: string; at: number; peer: string; nodeId: string }> = [];
    try {
      const dir = join(ctx.conflictsDir, 'resolved');
      for (const name of readdirSync(dir)
        .filter((file: string) => file.endsWith('.json'))
        .sort()
        .reverse()
        .slice(0, 100)) {
        let info: any = {};
        try {
          info = JSON.parse(readFileSync(join(dir, name), 'utf8'));
        } catch {
          // 历史损坏归档文件降级为空对象
        }
        schedule.push({
          file: name,
          at: Number(info.at) || 0,
          peer: String(info.peer || ''),
          nodeId: String(info.nodeId || ''),
        });
      }
    } catch {
      // 归档目录尚未创建时视为空列表
    }
    const stored = await ctx.call<StoredScheduleConflict[]>('syncConflictRecords', { includeArchived: true });
    for (const record of stored)
      if (record.archived && !schedule.some(item => item.file === record.file))
        schedule.push({ file: record.file, at: record.at, peer: record.peer, nodeId: record.detail.nodeId });
    schedule.sort((a, b) => b.at - a.at);
    return { content, schedule: schedule.slice(0, 100) };
  });

  ipcMain.handle('sync:resolve-conflict', async (event, file: unknown, choice: unknown) => {
    if (!ctx.canHandleConflicts(event.sender) || !isConflictFile(file) || (choice !== 'local' && choice !== 'incoming'))
      throw Error(t('无效的冲突选择。'));
    const conflict = await ctx.readScheduleConflict(file);
    const result = await ctx.call('syncResolveConflict', { file, choice, conflict });
    await ctx.archiveConflict(file, '已选择');
    const cfg = ctx.getConfig();
    if (cfg.enabled && cfg.peers.length) ctx.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:resolve-structure', async (event, payload: unknown) => {
    if (!ctx.contentSync || !ctx.canHandleConflicts(event.sender) || !payload || typeof payload !== 'object')
      throw Error(t('无效的冲突处理。'));
    const { nodeId, choice } = payload as { nodeId?: unknown; choice?: unknown };
    if (typeof nodeId !== 'string' || !nodeId) throw Error(t('无效的冲突处理。'));
    if (ctx.isEditingElsewhere(event.sender, nodeId)) throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
    const result = await ctx.call<{ status: string; title: string; versionId: string }>(
      'syncResolveStructure',
      payload,
    );
    if (result.status !== 'applied') return result;
    ctx.syncStatus.pendingItems = ctx.syncStatus.pendingItems.filter(
      (item: { nodeId: string }) => item.nodeId !== nodeId,
    );
    await ctx.refreshPendingCounts();
    try {
      ctx.syncStatus.contentConflicts = (await ctx.call<SyncConflictItem[]>('syncContentConflicts')).filter(
        item => item.kind === 'content',
      ).length;
    } catch {
      // 刷新计数失败不阻断已完成的冲突裁决
    }
    await ctx.appendContentHistory({
      at: Date.now(),
      nodeId,
      choice: choice === 'incoming' || choice === 'keep-deleted' ? 'discard' : 'version',
      versionId: result.versionId,
      title: result.title,
    });
    const cfg = ctx.getConfig();
    if (cfg.enabled && cfg.peers.length) ctx.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:choose-content', async (event, nodeId: unknown, heads: unknown, selected: unknown) => {
    if (
      !ctx.contentSync ||
      !ctx.canHandleConflicts(event.sender) ||
      typeof nodeId !== 'string' ||
      !nodeId ||
      !Array.isArray(heads) ||
      !heads.every(isVersionId) ||
      !isVersionId(selected)
    )
      throw Error(t('无效的冲突选择。'));
    if (ctx.isEditingElsewhere(event.sender, nodeId)) throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
    const result = await ctx.call('syncChooseContent', { nodeId, heads, selected });
    ctx.syncStatus.pendingItems = ctx.syncStatus.pendingItems.filter(
      (item: { nodeId: string }) => item.nodeId !== nodeId,
    );
    await ctx.refreshPendingCounts();
    try {
      ctx.syncStatus.contentConflicts = (await ctx.call<SyncConflictItem[]>('syncContentConflicts')).filter(
        item => item.kind === 'content',
      ).length;
    } catch {
      // 刷新计数失败不阻断已完成的冲突裁决
    }
    let title = '';
    try {
      title = String((await ctx.call<{ title?: string } | null>('get', { id: nodeId }))?.title || '');
    } catch {
      // 节点可能已被删除，历史记录留空标题即可
    }
    await ctx.appendContentHistory({ at: Date.now(), nodeId, choice: 'version', versionId: selected, title });
    const cfg = ctx.getConfig();
    if (cfg.enabled && cfg.peers.length) ctx.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:discard-content', async (event, nodeId: unknown) => {
    if (!ctx.contentSync || !ctx.canHandleConflicts(event.sender) || typeof nodeId !== 'string' || !nodeId)
      throw Error(t('无效的冲突处理。'));
    if (ctx.isEditingElsewhere(event.sender, nodeId)) throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
    const result = await ctx.call('syncDiscardContent', { nodeId });
    ctx.syncStatus.pendingItems = ctx.syncStatus.pendingItems.filter(
      (item: { nodeId: string }) => item.nodeId !== nodeId,
    );
    await ctx.refreshPendingCounts();
    try {
      ctx.syncStatus.contentConflicts = (await ctx.call<SyncConflictItem[]>('syncContentConflicts')).filter(
        item => item.kind === 'content',
      ).length;
    } catch {
      // 刷新计数失败不阻断已完成的冲突裁决
    }
    let title = '';
    try {
      title = String((await ctx.call<{ title?: string } | null>('get', { id: nodeId }))?.title || '');
    } catch {
      // 节点可能已被删除，历史记录留空标题即可
    }
    await ctx.appendContentHistory({ at: Date.now(), nodeId, choice: 'discard', versionId: '', title });
    const cfg = ctx.getConfig();
    if (cfg.enabled && cfg.peers.length) ctx.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:test-peer', async (event, address: unknown) => {
    const cfg = ctx.getConfig();
    if (
      !ctx.isMainWindow(event.sender) ||
      typeof address !== 'string' ||
      !cfg.peers.some(peer => peer.address === address)
    )
      throw Error(t('请先添加该对端。'));
    const started = Date.now();
    try {
      const reply = await syncPeerPost(address, ctx.getPassphrase())('/sync/health', {}, AbortSignal.timeout(5000));
      if (!['kasaneri', 'leafloop', 'IncrementalReading'].includes(reply?.app) || !Number.isFinite(reply.now))
        return { ok: false, message: t('对端返回了无效响应。') };
      const duration = Date.now() - started;
      const skew = Math.abs(reply.now - started - duration / 2);
      if (skew > SYNC_CLOCK_TOLERANCE_MS)
        return { ok: false, message: t('时钟偏差 {0} 秒，请先校准两端系统时间。', Math.round(skew / 1000)) };
      return { ok: true, message: t('连接正常 · {0} ms', duration) };
    } catch (reason) {
      const error = reason as Error & { status?: number; cause?: { code?: string } };
      if (error.status === 401) return { ok: false, message: t('口令不一致（401）。') };
      if (error.status === 408) return { ok: false, message: t('时钟偏差超出容差，请校准两端系统时间。') };
      if (error.status === 404) return { ok: false, message: t('对端不支持连接测试，请更新对端。') };
      if (error.name === 'TimeoutError') return { ok: false, message: t('连接超时（5 秒）。') };
      if (error.cause?.code === 'ECONNREFUSED') return { ok: false, message: t('连接被拒绝，请检查对端程序和端口。') };
      return {
        ok: false,
        message: error.status ? t('对端返回 HTTP {0}。', error.status) : t('连接失败，请检查对端地址和网络。'),
      };
    }
  });

  ipcMain.handle('sync:status', async (event, payload) => {
    if (!ctx.canHandleConflicts(event.sender)) throw Error(t('无效请求。'));
    return state(Boolean((payload as { light?: boolean } | undefined)?.light));
  });

  ipcMain.handle('sync:settings-conflicts', async event => {
    if (!ctx.isMainWindow(event.sender)) throw Error(t('无效请求。'));
    await ctx.waitForDatabase();
    return ctx.call<SettingsConflict[]>('syncSettingsConflicts');
  });

  ipcMain.handle('sync:resolve-settings-conflict', async (event, key: unknown, choice: unknown) => {
    if (
      !ctx.isMainWindow(event.sender) ||
      typeof key !== 'string' ||
      !key ||
      (choice !== 'local' && choice !== 'remote')
    )
      throw Error(t('无效的设置冲突选择。'));
    await ctx.waitForDatabase();
    const resolved = await ctx.call<SettingsSnapshot>('syncSettingsResolve', {
      key,
      choice,
      deviceId: ctx.syncDeviceId,
    });
    try {
      ctx.syncStatus.settingsConflicts = (await ctx.call<SettingsConflict[]>('syncSettingsConflicts')).length;
    } catch {
      // 刷新计数失败不阻断已完成的设置裁决
    }
    const cfg = ctx.getConfig();
    if (cfg.enabled && cfg.peers.length) ctx.scheduleSync(true);
    return resolved;
  });
}
