/** 设备与库的多对多授权。控制消息走配对通道；资料传输要求双方明确接受同一邀请。 */
import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import type { LibraryShare, ShareCommand, ShareRoute } from '../../core/model';
import { type SyncPeer, syncPeerPost } from '../auth-transport';
import { verifyDevice } from './device-pairing';
import { live, type ShareMessage, stale } from './share-book';
import type { RuntimeState } from './state-store';

function connected(state: RuntimeState) {
  return state.config.enabled && !state.deps.isGlobalPaused?.();
}
function enabled(state: RuntimeState) {
  return state.config.enabled && (state.deps.isLibrarySyncEnabled?.() ?? true);
}
function paired(state: RuntimeState, id: string) {
  return state.devices.list().find(d => d.deviceId === id && !d.paused);
}
function active(state: RuntimeState) {
  return state.shares.byLibrary(state.sharedId);
}
/** 一旦此库启用授权管理，取消/拒绝也不自动降级为旧地址模式。 */
export function sharedPeers(state: RuntimeState): SyncPeer[] {
  const rows = active(state);
  if (!rows.length) return state.config.peers;
  return rows.flatMap(row => {
    if (row.status !== 'accepted' || row.queued) return [];
    const d = paired(state, row.deviceId);
    return d ? d.addresses.map(address => ({ name: d.name, address })) : [];
  });
}
export function shareRoute(state: RuntimeState, deviceId?: string): ShareRoute | undefined {
  const rows = active(state);
  if (!rows.length) return;
  const row = deviceId && state.sharedId ? state.shares.pair(state.sharedId, deviceId) : undefined;
  if (!row || row.status !== 'accepted' || row.queued || !paired(state, row.deviceId) || !enabled(state))
    return stale();
  return { sharedId: row.sharedId, deviceId: state.deviceId, targetId: row.deviceId, inviteId: row.inviteId };
}
export function canTransfer(state: RuntimeState, route?: ShareRoute) {
  if (!route) return (state.deps.isLibrarySyncEnabled?.() ?? true) && !active(state).length;
  return enabled(state) && validGrant(state, state.sharedId, route);
}
export function validGrant(
  state: Pick<RuntimeState, 'shares' | 'devices' | 'deviceId'>,
  sharedId: string | undefined,
  route: ShareRoute,
) {
  if (
    !sharedId ||
    route.targetId !== state.deviceId ||
    route.sharedId !== sharedId ||
    !state.devices.list().some(device => device.deviceId === route.deviceId && !device.paused)
  )
    return false;
  const row = state.shares.find(route.inviteId);
  return (
    !!row && row.sharedId === sharedId && row.deviceId === route.deviceId && row.status === 'accepted' && !row.queued
  );
}
function interrupt(state: RuntimeState) {
  state.cycleController?.abort();
  state.lastOkAddresses = [];
  state.status.connected = false;
  state.peerBackoff.clear();
}
export function receiveShare(state: RuntimeState, message: ShareMessage) {
  if (!state.deps.sharing || !connected(state) || !message || !paired(state, message.deviceId)) return stale();
  const before = state.shares.list();
  const row = state.shares.receive(message);
  if (before !== state.shares.list()) interrupt(state);
  return { inviteId: row.inviteId, status: row.status };
}
export function registerShareIpc(ipc: Pick<IpcMain, 'handle'>, state: RuntimeState, schedule: () => void) {
  const book = state.shares;
  const controller = new AbortController(),
    signal = controller.signal;
  const host = state.deps.sharing;
  let sending: Promise<void> | undefined;
  const busy = new Set<string>();
  const creating = new Set<Promise<void>>();
  let nextDelivery = 0;
  const attempts = new Map<string, number>();
  async function deliver(row: LibraryShare) {
    const device = paired(state, row.deviceId),
      secret = state.passphrase;
    if (!device || !connected(state) || signal.aborted) return;
    const message: ShareMessage = {
      inviteId: row.inviteId,
      sharedId: row.sharedId,
      name: row.name,
      status: row.status,
      deviceId: state.deviceId,
      targetId: row.deviceId,
    };
    // 每轮每个设备只尝试一个地址，优先使用最近通过验证的地址，失败后轮换。
    const addresses = [device.lastAddress, ...device.addresses.filter(a => a !== device.lastAddress)];
    const attempt = attempts.get(device.deviceId) ?? 0;
    attempts.set(device.deviceId, (attempt + 1) % addresses.length);
    const address = addresses[attempt % addresses.length];
    try {
      await verifyDevice(address, device.deviceId, secret, signal);
      if (
        book.find(row.inviteId) !== row ||
        !connected(state) ||
        state.passphrase !== secret ||
        paired(state, row.deviceId) !== device ||
        signal.aborted
      )
        return;
      const timeout = new AbortController();
      const stop = () => timeout.abort();
      const timer = setTimeout(stop, 5000).unref();
      signal.addEventListener('abort', stop, { once: true });
      const ack = await syncPeerPost(address, secret)('/sync/share', message, timeout.signal).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', stop);
      });
      if (
        ack?.inviteId !== row.inviteId ||
        signal.aborted ||
        book.find(row.inviteId) !== row ||
        state.passphrase !== secret ||
        paired(state, row.deviceId) !== device
      )
        return;
      // 仅处理投递回执。远端同意必须经独立的签名请求到达，不能从普通响应提权。
      if (ack.status === 'revoked' || ack.status === 'rejected') book.replace(row, ack.status, false);
      else if (ack.status === row.status || row.status === 'pending') book.replace(row, row.status, false);
      attempts.delete(device.deviceId);
      if (row.status === 'accepted') schedule();
      return;
    } catch {
      /* 保留待投递状态，离线、超时或对端暂停后可重试。 */
    }
  }
  function flush() {
    if (sending) return sending;
    if (signal.aborted || !book.queued()) return Promise.resolve();
    const pending = book.list().filter(r => r.queued && paired(state, r.deviceId));
    if (!pending.length) return Promise.resolve();
    const selected: LibraryShare[] = [];
    const devices = new Set<string>();
    let offset = nextDelivery % pending.length;
    for (let i = 0; i < pending.length && selected.length < 4; i++) {
      const row = pending[offset];
      offset = (offset + 1) % pending.length;
      if (!devices.has(row.deviceId)) {
        devices.add(row.deviceId);
        selected.push(row);
      }
    }
    nextDelivery = (nextDelivery + 1) % pending.length;
    sending = Promise.all(selected.map(deliver))
      .then(() => {})
      .finally(() => {
        sending = undefined;
      });
    return sending;
  }
  async function flushInteractive() {
    // 到达上限即向 UI 返回“等待送达”；持久化队列不会因窗口关闭而消失。
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        flush(),
        new Promise<void>(done => {
          timeout = setTimeout(done, 1500).unref();
        }),
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }
  state.retryShares = flush;
  state.resendPendingShares = (deviceId?: string) => {
    if (signal.aborted || !connected(state)) return;
    const names = new Map((host?.registry().libraries ?? []).map(e => [e.sharedId, e.displayName || e.name]));
    book.requeuePendingOutgoing(deviceId, names);
    void flush();
  };
  const timer = setInterval(() => {
    if (book.queued() && connected(state)) void flush();
  }, 30000).unref();
  ipc.handle('sync:shares', async (event, cmd: ShareCommand) => {
    if (!state.deps.isSyncWindow?.(event.sender) || !host || !cmd) throw Error(t('无效请求。'));
    signal.throwIfAborted();
    if (cmd.action === 'list') return book.list();
    if (cmd.action === 'retry') {
      await flushInteractive();
      return book.list();
    }
    if (cmd.action === 'invite') {
      const entry = host.registry().libraries.find(e => e.sharedId === cmd.sharedId);
      // 全局或设备暂停时也允许先登记共享授权，投递由恢复同步后的队列完成。
      const device = state.devices.list().find(d => d.deviceId === cmd.deviceId);
      if (!entry || !device || !state.config.enabled)
        throw Error(t('请先启用当前库同步并设置两端相同的同步口令。'));
      if (cmd.expectVacant && book.pair(cmd.sharedId, cmd.deviceId)) return stale();
      if (entry.syncEnabled === false) {
        if (!cmd.activate || !cmd.expectVacant || !host.activate || book.byLibrary(entry.sharedId).some(live))
          return stale();
        try {
          host.activate(entry, () => book.invite(entry.sharedId, cmd.deviceId, entry.displayName || entry.name));
        } catch (error) {
          const created = book.pair(entry.sharedId, cmd.deviceId);
          if (created) book.replace(created, 'revoked', false);
          throw error;
        }
      } else {
        if (cmd.activate) return stale();
        host.check(entry.id, entry.sharedId);
        book.invite(entry.sharedId, cmd.deviceId, entry.displayName || entry.name);
      }
    } else if ('inviteId' in cmd) {
      const row = book.find(cmd.inviteId);
      if (!row || !live(row) || busy.has(row.inviteId)) return stale();
      if (cmd.action === 'revoke' && cmd.expected && cmd.expected !== row.status) return stale();
      if (cmd.action === 'revoke') book.replace(row, 'revoked', true);
      else {
        if (row.direction !== 'in' || row.status !== 'pending') return stale();
        if (cmd.action === 'reject') book.replace(row, 'rejected', true);
        else if (cmd.action === 'accept') {
          const device = paired(state, row.deviceId),
            secret = state.passphrase;
          const check = () => {
            if (
              signal.aborted ||
              !device ||
              !connected(state) ||
              secret !== state.passphrase ||
              paired(state, row.deviceId) !== device ||
              book.find(row.inviteId) !== row
            )
              return stale();
          };
          busy.add(row.inviteId);
          try {
            check();
            if (cmd.existingId) {
              host.check(cmd.existingId, row.sharedId);
            } else {
              if (typeof cmd.name !== 'string') return stale();
              const parent = await host.pick();
              if (!parent) return book.list();
              check();
              const creation = host.create(cmd.name, parent, row.sharedId, {
                passphrase: secret,
                port: state.config.port,
                deviceName: state.deviceName,
              });
              creating.add(creation);
              try {
                await creation;
              } finally {
                creating.delete(creation);
              }
            }
            check();
            book.replace(row, 'accepted', true);
          } finally {
            busy.delete(row.inviteId);
          }
        } else return stale();
      }
    } else return stale();
    interrupt(state);
    await state.activeSyncCycle;
    signal.throwIfAborted();
    await flushInteractive();
    schedule();
    return book.list();
  });
  return async () => {
    controller.abort();
    clearInterval(timer);
    state.retryShares = undefined;
    state.resendPendingShares = undefined;
    await Promise.allSettled([sending, ...creating]);
  };
}
