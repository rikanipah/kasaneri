/** 同步服务装配入口：拼装共享状态、对端协议、回合调度与 IPC 通道。 */

import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import type { ForceAdoptConfirmation, LibraryEntry } from '../../core/model';
import { inspectRestore, libraryDeclaration, pullRestore } from '../auth-transport';
import { createBackgroundSync, type ManageCommand } from './background';
import { registerSyncIpc } from './ipc-bridge';
import { createLibrarySession, toIpcContext } from './library-session';
import { shareRoute, validGrant } from './library-sharing';
import { groupForceConflicts, validateForceConfirmation, type ForceSource } from './force-inspection';
import { isTransientSyncError } from './peer-protocol';
import { requestPeerCardHistory } from './peer-card-history';
import { syncPaths } from './session-data';
import { runtimeIdentity, type SyncDependencies } from './state-store';

export type { PeerSyncContext } from './peer-protocol';
export { isTransientSyncError, runSyncWithPeer } from './peer-protocol';
export { backoffDelay } from './round-scheduler';
export type { SyncConfigState, SyncStatus } from './state-store';

/** 仅网络不可达允许换地址回退；HTTP 拒绝、解密、解析、校验、结构错误与落库失败必须原样抛出。 */
function isUnreachableNetworkError(error: unknown): boolean {
  const item = error as { name?: unknown; cause?: { code?: unknown } } | undefined;
  const code = typeof item?.cause?.code === 'string' ? item.cause.code : '';
  const offline = [
    'ECONNREFUSED',
    'ECONNRESET',
    'ENOTFOUND',
    'ETIMEDOUT',
    'ECONNABORTED',
    'EPIPE',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'EAI_AGAIN',
    'UND_ERR_SOCKET',
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
  ].includes(code);
  return offline || item?.name === 'TimeoutError' || item?.name === 'AbortError' || isTransientSyncError(error);
}

/** IPC 只注册一次，每次开库重新绑定。即便回到同一库，也不复用上一次的回调。 */
export function createSyncService(deps: SyncDependencies) {
  const identity = runtimeIdentity(deps, () => background?.changed());
  if (deps.globalPauseOnOpen) identity.shares.clearPendingIncoming();
  const background = deps.sharing?.background
    ? createBackgroundSync(deps, identity, deps.sharing.background)
    : undefined;
  type Handler = Parameters<IpcMain['handle']>[1];

  function open() {
    const id = deps.libraryId?.() ?? 'default';
    const paths = syncPaths(deps, id, deps.libraryRoot?.());
    let active = true;
    const check = () => {
      if (!active) throw Error(t('资料库正在切换。'));
    };
    const session = createLibrarySession(
      {
        ...deps,
        ...paths,
        libraryId: () => id,
        isGlobalPaused: () => Boolean(background?.globalPaused()),
        isLibrarySyncEnabled: () => active && !background?.paused(id) && (deps.isLibrarySyncEnabled?.() ?? true),
        isDatabaseRunning: () => active && deps.isDatabaseRunning(),
        waitForDatabase: async () => {
          check();
          await deps.waitForDatabase();
          check();
        },
        call: async <T = unknown>(action: string, payload?: unknown) => {
          check();
          const result = await deps.call<T>(action, payload);
          check();
          return result;
        },
      },
      identity,
    );
    const handlers = new Map<string, Handler>();
    session.registerIpc({
      handle: (name, fn) => {
        handlers.set(name, fn);
      },
    });
    return {
      session,
      handlers,
      check,
      retire: () => {
        active = false;
      },
    };
  }

  let current = open();
  let suspended = false;
  // 同一会话也可能重复加载；挂起即作废，不允许旧回执重新安装定时器。
  let loadGeneration = 0;
  const exporting = new Set<string>();
  async function manage(command: ManageCommand) {
    if (command.action === 'resume' && (!command.libraryId ? exporting.size > 0 : exporting.has(command.libraryId)))
      throw Error(t('正在备份…'));
    const owner = current;
    owner.check();
    if (!background) throw Error(t('无效请求。'));
    await background.manage(command);
    owner.check();
    if (
      command.action !== 'rescan' &&
      (!command.libraryId || command.libraryId === owner.session.state.deps.libraryId?.())
    )
      await owner.session.refreshLibrarySyncState();
    owner.check();
    if (!command.libraryId && command.action !== 'rescan') {
      owner.session.state.onGlobalPauseChanged?.(command.action === 'pause');
    }
    return background.rows();
  }
  const conflictActions = [
    'sync:conflicts',
    'sync:conflict-history',
    'sync:point-issues',
    'sync:clear-ratings',
    'sync:choose-ratings',
    'sync:resolve-conflict',
    'sync:settings-conflicts',
    'sync:resolve-settings-conflict',
  ];
  async function scopedConflict(
    entry: LibraryEntry,
    key: string,
    event: Parameters<Handler>[0],
    args: unknown[],
    browser?: Pick<SyncDependencies, 'isEditingElsewhere' | 'isOurWindow'>,
  ) {
    const owner = current;
    owner.check();
    if (!background || !deps.sharing) throw Error(t('资料库暂不可用。'));
    if (entry.sharedId === owner.session.state.sharedId) {
      const handler = owner.handlers.get(key);
      if (!handler || browser) throw Error(t('资料库正在切换。'));
      return handler(event, ...args);
    }
    return background.withConflicts(entry, async state => {
      owner.check();
      if (entry.sharedId !== state.sharedId) throw Error(t('资料库正在切换。'));
      const ctx = toIpcContext(state, state.conflicts!);
      if (browser) {
        ctx.windows.canHandleConflicts = sender => !!browser.isOurWindow?.(sender);
        ctx.windows.isEditingElsewhere = browser.isEditingElsewhere;
      }
      let handler: Handler | undefined;
      registerSyncIpc(
        {
          handle: (name, fn) => {
            if (name === key) handler = fn;
          },
        },
        ctx,
      );
      if (!handler) throw Error(t('无效请求。'));
      return handler(event, ...args);
    });
  }
  return {
    registerConflictBrowser(
      ipc: Pick<IpcMain, 'handle'>,
      entry: LibraryEntry,
      browser: Pick<SyncDependencies, 'isEditingElsewhere' | 'isOurWindow'>,
    ) {
      for (const key of [...conflictActions, 'sync:choose-content', 'sync:discard-content', 'sync:resolve-structure']) {
        ipc.handle(key, (event, ...args) => scopedConflict(entry, key, event, args, browser));
      }
    },
    manage,
    isGlobalPaused: () => Boolean(background?.globalPaused()),
    deviceName: () => current.session.state.deviceName,
    forceTargets(sharedId: string) {
      const state = current.session.state;
      if (sharedId !== state.sharedId) return [];
      const devices = new Map(state.devices.list().map(d => [d.deviceId, d.name]));
      return state.shares
        .byLibrary(sharedId)
        .filter(s => s.status === 'accepted' && !s.queued && devices.has(s.deviceId))
        .map(s => ({ name: devices.get(s.deviceId)!, id: s.deviceId, grant: s.inviteId }));
    },
    async inspectForceSync(sharedId: string) {
      const state = current.session.state;
      if (sharedId !== state.sharedId) throw Error(t('仅支持对当前打开的资料库执行强制同步。'));
      const globalPaused = Boolean(background?.globalPaused());
      const paired = state.devices.list();
      const deviceById = new Map(paired.map(d => [d.deviceId, d]));
      const targets = state.shares
        .byLibrary(sharedId)
        .filter(s => s.status === 'accepted' && !s.queued && deviceById.has(s.deviceId))
        .map(s => ({ name: deviceById.get(s.deviceId)!.name, id: s.deviceId, grant: s.inviteId }));
      const activeTarget = (id: string, grant: string) => {
        const row = state.shares.find(grant);
        const device = deviceById.get(id);
        return Boolean(
          row && row.sharedId === sharedId && row.deviceId === id && row.status === 'accepted' && !row.queued &&
            device && !device.paused,
        );
      };
      const hash = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
      // 每台有效目标只保留一个结果；同一代次的多个来源在 groupForceConflicts 中合并。
      const perDevice = new Map<string, ForceSource & { generation: string }>();
      // 旧缓存 fork 只作为离线来源：仅认仍在本库有效目标里的提供者；缓存的 at 是探测时间，不能冒充创建时间。
      const fork = deps.restore?.forkInfo?.(sharedId);
      const forkGeneration = fork && hash(fork.generation) ? fork.generation : undefined;
      const cachedOwner =
        forkGeneration && fork?.peerDeviceId
          ? targets.find(target => target.id === fork.peerDeviceId)
          : forkGeneration && targets.length === 1
            ? targets[0]
            : undefined;
      const cachedConflict = cachedOwner && activeTarget(cachedOwner.id, cachedOwner.grant) ? fork : undefined;
      if (cachedConflict && forkGeneration && cachedOwner) {
        const device = deviceById.get(cachedOwner.id)!;
        perDevice.set(cachedOwner.id, {
          generation: forkGeneration,
          peerDeviceId: cachedOwner.id,
          deviceName: device.name,
          peerName: cachedConflict.peerName || device.name,
          online: false,
        });
      }
      let localGen: string | null = null;
      if (!globalPaused && state.config.enabled && targets.length) {
        // 结构错误（如恢复代次非法）必须抛出，不能当作没有冲突。
        localGen = (await libraryDeclaration(deps.call)).restoreGeneration ?? null;
        const lineage = localGen ? await deps.restore?.lineage?.(sharedId) : undefined;
        const localLineage = lineage?.generation === localGen ? lineage : undefined;
        const secret = state.passphrase;
        const probeCtrl = new AbortController();
        for (const target of targets) {
          const device = deviceById.get(target.id);
          if (!device || device.paused) continue;
          const route = { sharedId, deviceId: state.deviceId, targetId: device.deviceId, inviteId: target.grant };
          if (!activeTarget(device.deviceId, target.grant)) continue;
          const addresses = [device.lastAddress, ...device.addresses.filter(a => a !== device.lastAddress)].filter(
            Boolean,
          );
          for (const address of addresses) {
            let block: Awaited<ReturnType<typeof inspectRestore>>;
            try {
              block = await inspectRestore(
                route,
                address,
                secret,
                deps.getVersion(),
                deps.call,
                probeCtrl.signal,
                state.deviceName,
              );
            } catch (error) {
              // 仅网络不可达算离线；HTTP 拒绝、解密、解析与结构错误必须向上抛出。
              if (isUnreachableNetworkError(error)) continue;
              throw error;
            }
            const offer = block?.offer;
            if (offer?.force && hash(offer.generation) && offer.generation !== localGen) {
              if (!hash(offer.digest)) throw Error(t('资料库完整性校验失败。'));
              const createdAt =
                typeof offer.createdAt === 'number' && Number.isFinite(offer.createdAt) && offer.createdAt > 0
                  ? offer.createdAt
                  : undefined;
              if (offer.sharedId !== sharedId) throw Error(t('资料库完整性校验失败。'));
              perDevice.set(device.deviceId, {
                localLineage,
                parents: offer.parents,
                generation: offer.generation,
                peerDeviceId: device.deviceId,
                deviceName: device.name,
                peerName: (typeof offer.initiatorName === 'string' && offer.initiatorName) || device.name,
                online: true,
                digest: offer.digest,
                ...(createdAt === undefined ? {} : { at: createdAt }),
              });
            }
            break;
          }
        }
      }
      if (current.session.state !== state || state.sharedId !== sharedId)
        throw Error(t('资料库正在切换。'));
      for (const source of perDevice.values()) {
        if (!source.online) continue;
        const target = targets.find(item => item.id === source.peerDeviceId);
        if (!target || !activeTarget(target.id, target.grant))
          throw Error(t('共享状态已改变，请刷新。'));
      }
      const { conflicts, conflict } = groupForceConflicts(perDevice);
      const binding = {
        sharedId,
        localGen,
        targets: targets.map(target => ({ id: target.id, grant: target.grant })),
      };
      return { targets, globalPaused, conflict, conflicts, binding };
    },
    async adoptForceSync(sharedId: string, confirmation?: string | ForceAdoptConfirmation) {
      const state = current.session.state;
      if (sharedId !== state.sharedId) throw Error(t('仅支持对当前打开的资料库执行强制同步。'));
      if (background?.globalPaused()) throw Error(t('当前处于全局暂停，请先点击「恢复同步」后再遵循对端强制同步。'));
      if (!deps.restore) throw Error(t('同步状态不可用'));
      const paired = state.devices.list();
      const deviceById = new Map(paired.map(d => [d.deviceId, d]));
      const accepted = state.shares
        .byLibrary(sharedId)
        .filter(s => s.status === 'accepted' && !s.queued && deviceById.has(s.deviceId));
      const confirmed = validateForceConfirmation(confirmation, accepted);
      const peerDeviceId =
        typeof confirmation === 'string' ? confirmation : confirmed?.peerDeviceId;
      const candidates = peerDeviceId ? accepted.filter(s => s.deviceId === peerDeviceId) : accepted;
      if (!candidates.length) throw Error(t('找不到对应的共享设备。'));
      if (confirmed && !candidates.length) throw Error(t('所选基准已变化，请重新核对。'));
      const secret = state.passphrase;
      const ctrl = new AbortController();
      for (const share of candidates) {
        const device = deviceById.get(share.deviceId)!;
        if (device.paused) continue;
        const route = { sharedId, deviceId: state.deviceId, targetId: device.deviceId, inviteId: share.inviteId };
        const addresses = [device.lastAddress, ...device.addresses.filter(a => a !== device.lastAddress)].filter(
          Boolean,
        );
        for (const address of addresses) {
          let committing = false;
          try {
            const queued = await pullRestore(
              deps.restore.receive,
              route,
              address,
              secret,
              deps.getVersion(),
              deps.call,
              ctrl.signal,
              commit => {
                if (commit) {
                  committing = true;
                  if (
                    !validGrant(state, state.sharedId, { ...route, deviceId: route.targetId, targetId: route.deviceId })
                  )
                    throw Error(t('共享状态已改变，请刷新。'));
                  return;
                }
                const grant = shareRoute(state, device.deviceId);
                if (!grant || grant.inviteId !== route.inviteId || secret !== state.passphrase)
                  throw Error(t('共享状态已改变，请刷新。'));
              },
              {
                adopt: true,
                peerDeviceId: device.deviceId,
                peerName: device.name,
                localName: state.deviceName,
                ...(confirmed
                  ? { expectedGeneration: confirmed.generation, expectedDigest: confirmed.digest }
                  : {}),
              },
            );
            if (queued) return true;
          } catch (error) {
            // 导入、校验、基准变化或落库失败必须原样抛出，绝不被后续网络错误掩盖或换地址重做；仅网络不可达回退。
            if (committing || !isUnreachableNetworkError(error)) throw error;
          }
        }
      }
      throw Error(t('无法从对端拉取强制同步数据，请确认对端在线且已恢复同步。'));
    },
    async withPausedLibrary<T>(id: string, run: () => Promise<T>) {
      if (exporting.has(id)) throw Error(t('正在备份…'));
      exporting.add(id);
      try {
        await manage({ action: 'pause', libraryId: id });
        return await run();
      } finally {
        exporting.delete(id);
      }
    },
    libraryRow: (id: string) => background?.rows().find(row => row.libraryId === id),
    withExclusiveLibrary: <T>(id: string, run: () => Promise<T>) =>
      background ? background.exclusive(id, run) : run(),
    registerIpc(ipc: Pick<IpcMain, 'handle'>) {
      if (background)
        ipc.handle('sync:manage', (event, command: ManageCommand) => {
          if (!deps.isSyncWindow?.(event.sender)) throw Error(t('无效请求。'));
          return manage(command);
        });
      ipc.handle('sync:library-conflict', (event, sharedId: unknown, key: unknown, ...args: unknown[]) => {
        if (!deps.isSyncWindow?.(event.sender) || typeof key !== 'string' || !conflictActions.includes(key))
          throw Error(t('无效请求。'));
        const entry = deps.sharing?.registry().libraries.find(row => row.sharedId === sharedId);
        if (!entry) throw Error(t('资料库不存在。'));
        return scopedConflict(entry, key, event, args);
      });
      // 对端当前学习历史只在浏览窗口打开的当前库按需读取；同步窗口、主窗口与其他库一律拒绝。
      ipc.handle('sync:peer-card-history', async (event, payload: unknown) => {
        if (deps.isSyncWindow?.(event.sender) || !deps.isOurWindow?.(event.sender) || deps.isMainWindow(event.sender))
          throw Error(t('无效请求。'));
        const owner = current;
        owner.check();
        if (new URL(event.sender.getURL()).searchParams.get('browser') !== '1') throw Error(t('无效请求。'));
        const result = await requestPeerCardHistory(owner.session.state, payload);
        owner.check();
        return result;
      });
      for (const key of current.handlers.keys()) {
        ipc.handle(key, async (event, ...args) => {
          const owner = current;
          owner.check();
          const handler = owner.handlers.get(key);
          if (!handler) throw Error(t('无效请求。'));
          let result = await handler(event, ...args);
          owner.check();
          // 连接参数可以保留，管理窗口与主窗口都显示当前库实际的普通同步开关。
          if (deps.pauseOnOpen && background && result?.config && typeof result.librarySyncEnabled === 'boolean') {
            result = {
              ...result,
              config: { ...result.config, enabled: result.config.enabled && result.librarySyncEnabled },
              paused: background.globalPaused(),
            };
          } else if (background && result?.config && typeof result === 'object') {
            result = { ...result, paused: background.globalPaused() };
          }
          if (key === 'sync:configure' && background) await background.connectionChanged();
          if (key === 'sync:shares' && args[0]?.action === 'invite' && args[0]?.activate) {
            await background?.reconcile();
            if (args[0].sharedId === owner.session.state.sharedId) await owner.session.refreshLibrarySyncState();
            owner.check();
          }
          if (key === 'sync:status' && background) {
            const overview = deps.isSyncWindow?.(event.sender);
            const names = new Map(deps.sharing?.registry().libraries.map(e => [e.sharedId, e.displayName || e.name]));
            const logs = overview
              ? identity.activity.flatMap(({ sharedId, entry }) => {
                  const library = names.get(sharedId);
                  return library ? [{ ...entry, library }] : [];
                })
              : undefined;
            const libraries = background.rows();
            for (const row of libraries) {
              if (row.phase !== 'paused') continue;
              // 暂停后不再显示过期的网络错误，保留需要用户裁决的强制同步分叉。
              row.error = deps.restore?.forkWarning?.(row.sharedId);
              if (row.error && row.sharedId === owner.session.state.sharedId) result.status.error = row.error;
            }
            return { ...result, logs, libraries, paused: background.globalPaused() };
          }
          return result;
        });
      }
    },
    async suspend(nextId?: string) {
      loadGeneration++;
      suspended = true;
      current.retire();
      if (!nextId && deps.globalPauseOnOpen) identity.shares.clearPendingIncoming();
      try {
        await Promise.all([background?.suspend(nextId), current.session.suspend()]);
      } finally {
        if (!nextId || !background) identity.verify.close();
      }
    },
    async loadSettings() {
      if (suspended) current = open();
      suspended = false;
      const owner = current;
      const generation = ++loadGeneration;
      const isCurrent = () => generation === loadGeneration;
      await background?.attach(owner.session.state);
      if (isCurrent()) await owner.session.loadSettings(isCurrent);
      if (isCurrent()) await background?.connectionChanged();
    },
    async refreshLibrarySyncState(id?: string) {
      await background?.reconcile();
      if (!id || id === current.session.state.deps.libraryId?.()) await current.session.refreshLibrarySyncState();
    },
    notifyLocalChange: (action?: string) => {
      if (!suspended) current.session.notifyLocalChange(action);
    },
    stopDiscovery: () => current.session.stopDiscovery(),
  };
}
