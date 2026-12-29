/** 同步服务的 IPC 通道：配置保存、手动同步、冲突裁决、连接测试与状态查询。 */
import { readdirSync, readFileSync } from 'node:fs';
import { saveConnection } from './save-connection';
import { hostname } from 'node:os';
import { join } from 'node:path';
import type { IpcMain, WebContents } from 'electron';
import { t } from '../../core/i18n';
import type { SettingsConflict, SettingsSnapshot, SyncConflictHistory, SyncConflictItem } from '../../core/model';
import { localAddresses, normalizePeers, SYNC_CLOCK_TOLERANCE_MS, syncPeerPost, syncTraffic } from '../auth-transport';
import type { StoredScheduleConflict } from '../conflicts';
import { checkConflictDeletion, isConflictFile } from '../conflicts';
import { countSettingsConflicts, summarizePending } from '../../core/sync-conflict-counts';
import { applyContentConflictCounts, conflictListCounts, loadSettingsConflictCount } from './conflict-summary';
import { verifyDevice } from './device-pairing';
import { isVersionId } from '../content-sync';
import type { SyncConfigState, SyncFailureState, SyncStatus } from './state-store';

export type ContentHistoryEntry = {
  at: number;
  nodeId: string;
  choice: string;
  versionId: string;
  title: string;
};

export type SyncIpcConfig = {
  getConfig: () => SyncConfigState;
  pairedId?: (address: string) => string | undefined;
  effectivePeers?: () => SyncConfigState['peers'];
  setConfig: (next: SyncConfigState) => void;
  getPassphrase: () => string;
  setPassphrase: (next: string) => void;
  getDeviceName: () => string;
  setDeviceName: (next: string) => void;
  isServerListening: () => boolean;
  listeningAddress?: () => { port: number; local: boolean } | undefined;
};

export type SyncIpcDatabase = {
  deviceProfile?: import('./state-store').DeviceProfileStore;
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  waitForDatabase: () => Promise<void>;
  isDatabaseRunning: () => boolean;
  isLibrarySyncEnabled?: () => boolean;
};

export type SyncIpcWindows = {
  isSyncWindow?: (sender: WebContents) => boolean;
  isMainWindow: (sender: WebContents) => boolean;
  canHandleConflicts: (sender: WebContents) => boolean;
  isEditingElsewhere: (sender: WebContents, nodeId: string) => boolean;
};

export type SyncIpcLifecycle = {
  abortAndWaitCycle: () => Promise<void>;
  startSyncServer: () => Promise<void>;
  syncDiscoveryLifecycle: () => void;
  scheduleSync: (nudgeAfter?: boolean) => void;
  runSyncCycle: () => Promise<void>;
  nudgePeersToPull: () => Promise<void>;
  clearPeerBackoff: () => void;
  refreshPendingCounts: () => Promise<void>;
};

export type SyncIpcRecords = {
  conflictsDir: string;
  syncDeviceId: string;
  syncStatus: SyncStatus;
  listScheduleConflicts: () => Promise<SyncConflictItem[]>;
  readScheduleConflict: (file: string) => Promise<unknown>;
  archiveConflict: (file: string, reason: string) => Promise<void>;
  readContentHistory: () => ContentHistoryEntry[];
  appendContentHistory: (entry: ContentHistoryEntry) => Promise<void>;
  failureState: () => SyncFailureState;
  isChangePushBusy: () => boolean;
};

export interface SyncIpcContext {
  contentSync?: boolean;
  config: SyncIpcConfig;
  database: SyncIpcDatabase;
  windows: SyncIpcWindows;
  lifecycle: SyncIpcLifecycle;
  records: SyncIpcRecords;
}

export function registerSyncIpc(ipcMain: Pick<IpcMain, 'handle'>, ctx: SyncIpcContext): void {
  let configurationQueue = Promise.resolve();

  const state = async (light = false) => {
    let settingsConflicts = Number(ctx.records.syncStatus.settingsConflicts) || 0;
    if (!light) {
      // 数据库尚未就绪、已关闭或读取失败时保留上次计数。
      const loaded = await loadSettingsConflictCount(ctx.database);
      if (loaded !== undefined) {
        settingsConflicts = loaded;
        ctx.records.syncStatus.settingsConflicts = loaded;
      }
    }
    if (!light) await ctx.records.listScheduleConflicts();
    const cfg = ctx.config.getConfig();
    return {
      status: {
        ...ctx.records.syncStatus,
        pendingCounts: summarizePending(
          ctx.records.syncStatus.structurePendingEntries,
          ctx.records.syncStatus.pendingItems,
        ),
        conflicts: Number(ctx.records.syncStatus.conflicts) || 0,
        contentConflicts: Number(ctx.records.syncStatus.contentConflicts) || 0,
        settingsConflicts,
        pendingPush: ctx.records.isChangePushBusy(),
        failures: ctx.records.failureState(),
      },
      config: light && ctx.config.effectivePeers ? { ...cfg, peers: ctx.config.effectivePeers() } : cfg,
      deviceId: ctx.records.syncDeviceId,
      deviceName: ctx.config.getDeviceName(),
      hasPassphrase: Boolean(ctx.config.getPassphrase()),
      librarySyncEnabled: ctx.database.isLibrarySyncEnabled ? ctx.database.isLibrarySyncEnabled() : true,
      addresses: localAddresses(),
      port: cfg.port,
      settingsConflicts,
    };
  };

  const canConfigure = (sender: WebContents) => ctx.windows.isMainWindow(sender) || ctx.windows.isSyncWindow?.(sender);
  const canResolve = (sender: WebContents) =>
    ctx.windows.canHandleConflicts(sender) || ctx.windows.isSyncWindow?.(sender);
  ipcMain.handle('sync:configuration', async event => {
    if (!ctx.windows.isSyncWindow?.(event.sender)) throw Error(t('无效请求。'));
    return { ...(await state()), passphrase: ctx.config.getPassphrase() };
  });
  ipcMain.handle('sync:configure', async (event, payload: unknown) => {
    if (!canConfigure(event.sender)) throw Error(t('无效请求。'));
    const input = (payload || {}) as {
      enabled?: unknown;
      startEnabled?: unknown;
      port?: unknown;
      peers?: unknown;
      expectedPeers?: unknown;
      passphrase?: unknown;
      name?: unknown;
    };
    const update = configurationQueue.then(async () => {
      if (!ctx.database.isDatabaseRunning()) throw Error(t('资料库暂不可用。'));
      await ctx.database.waitForDatabase();
      const prevConfig = ctx.config.getConfig();
      if (input.expectedPeers !== undefined && JSON.stringify(input.expectedPeers) !== JSON.stringify(prevConfig.peers))
        throw Error(t('设备地址已变化，请重新打开编辑。'));
      const prevPassphrase = ctx.config.getPassphrase();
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
      const name =
        typeof input.name === 'string' ? input.name.trim().slice(0, 80) || hostname() : ctx.config.getDeviceName();
      await saveConnection(ctx, config, name, passphrase);
      const changedSecret = passphrase !== prevPassphrase;
      const changedPeers = JSON.stringify(config.peers) !== JSON.stringify(prevConfig.peers);
      const restart =
        config.enabled !== prevConfig.enabled ||
        config.port !== prevConfig.port ||
        changedSecret ||
        (config.enabled && !ctx.config.isServerListening());
      ctx.config.setConfig(config);
      ctx.config.setPassphrase(passphrase);
      ctx.config.setDeviceName(name);

      const live = new Set(config.peers.map(peer => peer.address));
      for (const address of Object.keys(ctx.records.syncStatus.peerVersions))
        if (!live.has(address)) delete ctx.records.syncStatus.peerVersions[address];
      for (const address of Object.keys(ctx.records.syncStatus.peerBuilds))
        if (!live.has(address)) delete ctx.records.syncStatus.peerBuilds[address];
      if (restart || changedPeers) {
        await ctx.lifecycle.abortAndWaitCycle();
        ctx.records.syncStatus.connected = false;
        ctx.records.syncStatus.error = '';
        if (restart) await ctx.lifecycle.startSyncServer();
        ctx.lifecycle.syncDiscoveryLifecycle();
        if (config.enabled) ctx.lifecycle.scheduleSync();
      } else {
        ctx.lifecycle.syncDiscoveryLifecycle();
      }
      return ctx.windows.isSyncWindow?.(event.sender)
        ? { ...(await state()), passphrase: ctx.config.getPassphrase() }
        : state();
    });
    configurationQueue = update.then(
      () => {},
      () => {},
    );
    return update;
  });

  ipcMain.handle('sync:now', async event => {
    if (!canConfigure(event.sender)) throw Error(t('无效请求。'));
    ctx.lifecycle.clearPeerBackoff();
    await ctx.lifecycle.runSyncCycle();
    await ctx.lifecycle.nudgePeersToPull();
    return state();
  });

  ipcMain.handle('sync:full-content', async event => {
    if (!canConfigure(event.sender)) throw Error(t('无效请求。'));
    if (!ctx.contentSync) throw Error(t('卡片内容同步未启用。'));
    await ctx.database.waitForDatabase();
    const prepared = await ctx.database.call<{ queued: number; captured: number }>('syncContentPrepareFull');
    const cfg = ctx.config.getConfig();
    if (cfg.enabled && (ctx.config.effectivePeers?.() ?? cfg.peers).length) {
      ctx.lifecycle.clearPeerBackoff();
      await ctx.lifecycle.runSyncCycle();
      await ctx.lifecycle.nudgePeersToPull();
    }
    return { ...(await state()), prepared };
  });

  ipcMain.handle('sync:point-issues', async (event, after: unknown) => {
    if (!canResolve(event.sender)) throw Error(t('无效请求。'));
    if (
      after !== null &&
      (!after ||
        typeof after !== 'object' ||
        Array.isArray(after) ||
        Object.keys(after).some(k => k !== 'cardId' && k !== 'pointId'))
    )
      throw Error(t('无效请求。'));
    return ctx.database.call('syncPointIssues', { after });
  });
  const updateContentCounts = (items: SyncConflictItem[]) => applyContentConflictCounts(ctx.records.syncStatus, items);
  ipcMain.handle('sync:conflicts', async event => {
    if (!canResolve(event.sender)) throw Error(t('无效请求。'));
    const items = await ctx.records.listScheduleConflicts();
    if (ctx.contentSync) {
      const contentItems = await ctx.database.call<SyncConflictItem[]>('syncContentConflicts');
      items.push(...contentItems);
    }
    const summary = await conflictListCounts(items, ctx.database, ctx.contentSync ? ctx.records.syncStatus : undefined);
    return { ...summary, items };
  });

  ipcMain.handle('sync:conflict-history', async event => {
    if (!canResolve(event.sender)) throw Error(t('无效请求。'));
    const content = ctx.records.readContentHistory();
    const schedule: SyncConflictHistory['schedule'] = [];
    try {
      const dir = join(ctx.records.conflictsDir, 'resolved');
      for (const name of readdirSync(dir)
        .filter((file: string) => file.endsWith('.json'))
        .sort()
        .reverse()
        .slice(0, 100)) {
        let info: { at?: number; peer?: string; nodeId?: string } = {};
        try {
          info = JSON.parse(readFileSync(join(dir, name), 'utf8')) ?? {};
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
    const stored = await ctx.database.call<StoredScheduleConflict[]>('syncConflictRecords', { includeArchived: true });
    for (const record of stored) {
      if (!record.archived) continue;
      const nodeId = record.detail.nodeId;
      const prior = schedule.find(item => item.file === record.file && (!item.nodeId || item.nodeId === nodeId));
      const item: SyncConflictHistory['schedule'][number] = prior ?? {
        file: record.file,
        at: record.at,
        peer: record.peer,
        nodeId,
      };
      if (prior) {
        prior.nodeId = nodeId;
        prior.peer = record.peer || prior.peer;
        prior.at = record.at || prior.at;
      } else schedule.push(item);
      if (record.reason === '已被最新选择取代') item.reason = record.reason;
    }
    schedule.sort((a, b) => b.at - a.at);
    return { content, schedule: schedule.slice(0, 100) };
  });

  ipcMain.handle('sync:clear-ratings', event => {
    if (!canResolve(event.sender)) throw Error(t('无效请求。'));
    return ctx.database.call('syncClearRatings');
  });
  ipcMain.handle('sync:choose-ratings', async (event, payload: unknown) => {
    if (!canResolve(event.sender)) throw Error(t('无效请求。'));
    const cardId = (payload as { cardId?: unknown } | null)?.cardId;
    if (typeof cardId !== 'string' || !cardId) throw Error(t('无效请求。'));
    if (ctx.windows.isEditingElsewhere(event.sender, cardId)) throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
    const result = await ctx.database.call('syncChooseRatings', payload);
    await ctx.lifecycle.refreshPendingCounts();
    const cfg = ctx.config.getConfig();
    if (cfg.enabled && (ctx.config.effectivePeers?.() ?? cfg.peers).length) ctx.lifecycle.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:resolve-conflict', async (event, file: unknown, choice: unknown) => {
    if (!canResolve(event.sender) || !isConflictFile(file) || (choice !== 'local' && choice !== 'incoming'))
      throw Error(t('无效的冲突选择。'));
    const conflict = await ctx.records.readScheduleConflict(file);
    const result = await ctx.database.call('syncResolveConflict', { file, choice, conflict });
    await ctx.records.archiveConflict(file, '已选择');
    const cfg = ctx.config.getConfig();
    if (cfg.enabled && (ctx.config.effectivePeers?.() ?? cfg.peers).length) ctx.lifecycle.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:resolve-structure', async (event, payload: unknown) => {
    if (!ctx.contentSync || !ctx.windows.canHandleConflicts(event.sender) || !payload || typeof payload !== 'object')
      throw Error(t('无效的冲突处理。'));
    const { nodeId, choice } = payload as { nodeId?: unknown; choice?: unknown };
    if (typeof nodeId !== 'string' || !nodeId) throw Error(t('无效的冲突处理。'));
    if (ctx.windows.isEditingElsewhere(event.sender, nodeId)) throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
    if (choice === 'incoming' || choice === 'delete-subtree')
      await checkConflictDeletion(ctx.database, ctx.records.conflictsDir, nodeId);
    const result = await ctx.database.call<{ status: string; title: string; versionId: string }>(
      'syncResolveStructure',
      payload,
    );
    if (result.status !== 'applied') return result;
    ctx.records.syncStatus.pendingItems = ctx.records.syncStatus.pendingItems.filter(item => item.nodeId !== nodeId);
    await ctx.lifecycle.refreshPendingCounts();
    try {
      updateContentCounts(await ctx.database.call<SyncConflictItem[]>('syncContentConflicts'));
    } catch {
      // 刷新计数失败不阻断已完成的冲突裁决
    }
    await ctx.records.appendContentHistory({
      at: Date.now(),
      nodeId,
      choice: choice === 'incoming' || choice === 'keep-deleted' || choice === 'delete-subtree' ? 'discard' : 'version',
      versionId: result.versionId,
      title: result.title,
    });
    const cfg = ctx.config.getConfig();
    if (cfg.enabled && (ctx.config.effectivePeers?.() ?? cfg.peers).length) ctx.lifecycle.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:choose-content', async (event, nodeId: unknown, heads: unknown, selected: unknown) => {
    if (
      !ctx.contentSync ||
      !ctx.windows.canHandleConflicts(event.sender) ||
      typeof nodeId !== 'string' ||
      !nodeId ||
      !Array.isArray(heads) ||
      !heads.every(isVersionId) ||
      !isVersionId(selected)
    )
      throw Error(t('无效的冲突选择。'));
    if (ctx.windows.isEditingElsewhere(event.sender, nodeId)) throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
    await checkConflictDeletion(ctx.database, ctx.records.conflictsDir, nodeId, selected);
    const result = await ctx.database.call('syncChooseContent', { nodeId, heads, selected });
    ctx.records.syncStatus.pendingItems = ctx.records.syncStatus.pendingItems.filter(item => item.nodeId !== nodeId);
    await ctx.lifecycle.refreshPendingCounts();
    try {
      updateContentCounts(await ctx.database.call<SyncConflictItem[]>('syncContentConflicts'));
    } catch {
      // 刷新计数失败不阻断已完成的冲突裁决
    }
    let title = '';
    try {
      title = String((await ctx.database.call<{ title?: string } | null>('get', { id: nodeId }))?.title || '');
    } catch {
      // 节点可能已被删除，历史记录留空标题即可
    }
    await ctx.records.appendContentHistory({
      at: Date.now(),
      nodeId,
      choice: 'version',
      versionId: selected,
      title,
    });
    const cfg = ctx.config.getConfig();
    if (cfg.enabled && (ctx.config.effectivePeers?.() ?? cfg.peers).length) ctx.lifecycle.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:discard-content', async (event, nodeId: unknown, heads?: unknown) => {
    if (!ctx.contentSync || !ctx.windows.canHandleConflicts(event.sender) || typeof nodeId !== 'string' || !nodeId)
      throw Error(t('无效的冲突处理。'));
    if (ctx.windows.isEditingElsewhere(event.sender, nodeId)) throw Error(t('请先保存并关闭这张卡片的独立编辑窗口。'));
    await checkConflictDeletion(ctx.database, ctx.records.conflictsDir, nodeId);
    const result = await ctx.database.call('syncDiscardContent', { nodeId, heads });
    ctx.records.syncStatus.pendingItems = ctx.records.syncStatus.pendingItems.filter(item => item.nodeId !== nodeId);
    await ctx.lifecycle.refreshPendingCounts();
    try {
      updateContentCounts(await ctx.database.call<SyncConflictItem[]>('syncContentConflicts'));
    } catch {
      // 刷新计数失败不阻断已完成的冲突裁决
    }
    let title = '';
    try {
      title = String((await ctx.database.call<{ title?: string } | null>('get', { id: nodeId }))?.title || '');
    } catch {
      // 节点可能已被删除，历史记录留空标题即可
    }
    await ctx.records.appendContentHistory({ at: Date.now(), nodeId, choice: 'discard', versionId: '', title });
    const cfg = ctx.config.getConfig();
    if (cfg.enabled && (ctx.config.effectivePeers?.() ?? cfg.peers).length) ctx.lifecycle.scheduleSync(true);
    return result;
  });

  ipcMain.handle('sync:test-peer', async (event, address: unknown) => {
    const cfg = ctx.config.getConfig();
    if (!canConfigure(event.sender) || typeof address !== 'string') throw Error(t('无效请求。'));
    const pairedId = ctx.config.pairedId?.(address);
    if (!pairedId && !cfg.peers.some(peer => peer.address === address)) throw Error(t('请先添加该对端。'));
    const started = Date.now();
    try {
      if (pairedId) {
        await verifyDevice(address, pairedId, ctx.config.getPassphrase(), AbortSignal.timeout(5000));
        return { ok: true, message: t('连接正常 · {0} ms', Date.now() - started) };
      }
      const reply = await syncPeerPost(address, ctx.config.getPassphrase())(
        '/sync/health',
        {},
        AbortSignal.timeout(5000),
      );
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
    if (ctx.windows.isSyncWindow?.(event.sender)) {
      const snapshot = await state(true);
      const listener = ctx.config.listeningAddress?.();
      return {
        ...snapshot,
        configuredPeers: ctx.config.getConfig().peers,
        traffic: syncTraffic.read(),
        uptime: process.uptime(),
        listening: !!listener,
        port: listener?.port,
        addresses: !listener ? [] : listener.local ? [{ kind: t('仅本机'), address: '127.0.0.1' }] : snapshot.addresses,
      };
    }
    if (!ctx.windows.canHandleConflicts(event.sender)) throw Error(t('无效请求。'));
    return state(Boolean((payload as { light?: boolean } | undefined)?.light));
  });

  ipcMain.handle('sync:settings-conflicts', async (event, summary?: unknown) => {
    if (!canConfigure(event.sender)) throw Error(t('无效请求。'));
    await ctx.database.waitForDatabase();
    const items = await ctx.database.call<SettingsConflict[]>('syncSettingsConflicts');
    return summary === true ? { items, count: countSettingsConflicts(items) } : items;
  });

  ipcMain.handle('sync:resolve-settings-conflict', async (event, key: unknown, choice: unknown) => {
    if (!canConfigure(event.sender) || typeof key !== 'string' || !key || (choice !== 'local' && choice !== 'remote'))
      throw Error(t('无效的设置冲突选择。'));
    await ctx.database.waitForDatabase();
    const resolved = await ctx.database.call<SettingsSnapshot>('syncSettingsResolve', {
      key,
      choice,
      deviceId: ctx.records.syncDeviceId,
    });
    const settingsConflicts = await loadSettingsConflictCount(ctx.database);
    if (settingsConflicts !== undefined) ctx.records.syncStatus.settingsConflicts = settingsConflicts;
    const cfg = ctx.config.getConfig();
    if (cfg.enabled && (ctx.config.effectivePeers?.() ?? cfg.peers).length) ctx.lifecycle.scheduleSync(true);
    return resolved;
  });
}
