/** 按本机保存配对设备。发现结果仅供选择，登记或重连均须对端确认身份。 */
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import type { DeviceCommand, DeviceProbe } from '../../core/model';
import { LAN_ANNOUNCE_TTL_MS, syncTraffic } from '../auth-transport';
import {
  contact,
  createDeviceBook,
  createDeviceProber,
  DeviceMismatch,
  deviceAddress,
  receivePairRequest,
  validateList,
  verifyDevice,
} from './device-book';
import {
  localPairAddresses,
  makePairProof,
  PAIR_OUTGOING_TTL_MS,
  type PairResponse,
  promoteOutgoingPair,
  pruneOutgoingPairs,
  sendPairMessage,
  verifyPairProof,
} from './pair-handshake';
import type { OutgoingPairState, RuntimeState } from './state-store';

export { createDeviceBook, deviceAddress, receivePairRequest, verifyDevice };

export function registerDeviceIpc(ipc: Pick<IpcMain, 'handle'>, state: RuntimeState, discovery: () => void) {
  state.pairRequests.clear();
  state.outgoingPairRequests.clear();
  state.pairNotices.length = 0;
  try {
    rmSync(join(state.deps.stateDir, 'pair-requests.json'), { force: true });
  } catch {
    // 忽略删除旧缓存失败
  }
  const controller = new AbortController();
  const signal = controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const {
    probeCache,
    globallyPaused,
    probeAddress,
    probeAll,
    syncProbeTimer,
    snapshot,
    stop: stopProber,
  } = createDeviceProber(state, signal);
  ipc.handle('sync:devices', async (event, command: DeviceCommand) => {
    if (!state.deps.isSyncWindow?.(event.sender) || !command) throw Error(t('无效请求。'));
    signal.throwIfAborted();
    const { action } = command;
    if (action === 'list') {
      probeAll(false);
      syncProbeTimer();
      return snapshot();
    }
    const before = state.devices.list();
    const draft = 'device' in command ? command.device : undefined;
    const id = 'deviceId' in command ? command.deviceId : draft?.deviceId;
    const old = before.find(d => d.deviceId === id);
    if (action === 'pause' || action === 'remove') {
      if (!old) throw Error(t('设备状态已经改变，请刷新。'));
      probeCache.delete(old.deviceId);
      if (action === 'remove') state.shares.removeDevice(old.deviceId);
      state.devices.replace(
        action === 'pause' ? before.map(d => (d === old ? { ...d, paused: true } : d)) : before.filter(d => d !== old),
      );
      if (action === 'remove') syncTraffic.forget(old.deviceId);
      state.cycleController?.abort();
      await state.activeSyncCycle;
      state.lastOkAddresses = [];
      syncProbeTimer();
      return snapshot();
    }
    if (action === 'reject-request') {
      const req = id ? state.pairRequests.get(id) : undefined;
      if (id) state.pairRequests.delete(id);
      if (req && state.config.enabled && !globallyPaused()) {
        const body = {
          deviceId: state.deviceId,
          name: state.deviceName,
          port: state.config.port,
          addresses: [],
          ...(req.requestId
            ? { requestId: req.requestId, proof: makePairProof(state.passphrase, req.requestId, state.deviceId) }
            : {}),
          decision: 'rejected',
        };
        for (const addr of req.addresses) {
          try {
            await sendPairMessage(addr, state.passphrase, body, signal, 3000);
            break;
          } catch {
            // 对端已离线或地址不可达时尝试下一条
          }
        }
      }
      return snapshot();
    }
    if (action === 'cancel-request') {
      const sent = id ? state.outgoingPairRequests.get(id) : undefined;
      if (id) state.outgoingPairRequests.delete(id);
      if (sent && state.config.enabled && !globallyPaused()) {
        await sendPairMessage(
          sent.lastAddress,
          sent.secret,
          {
            deviceId: state.deviceId,
            name: state.deviceName,
            port: state.config.port,
            addresses: [],
            requestId: sent.requestId,
            decision: 'cancelled',
          },
          signal,
          3000,
        ).catch(() => {});
      }
      return snapshot();
    }
    if (action === 'probe') {
      if (!old || old.paused || globallyPaused() || !state.config.enabled) return snapshot();
      const prev = probeCache.get(old.deviceId);
      const probes = await Promise.all(
        old.addresses.map(address => probeAddress(address, old.deviceId, state.passphrase)),
      );
      signal.throwIfAborted();
      const current = state.devices.list().find(d => d.deviceId === old.deviceId);
      if (current && !current.paused && !globallyPaused()) {
        const okProbe = probes.find(p => p.ok);
        const now = Date.now();
        probeCache.set(current.deviceId, { probes, at: now, online: Boolean(okProbe) });
        if (okProbe) {
          if (!prev?.online) {
            state.resendPendingShares?.(current.deviceId);
          }
          if (current.lastAddress !== okProbe.address || now - current.verifiedAt > 5 * 60_000) {
            const list = state.devices.list();
            if (list.includes(current)) {
              state.devices.replace(
                list.map(d => (d === current ? { ...d, verifiedAt: now, lastAddress: okProbe.address } : d)),
              );
            }
          }
        }
      }
      syncProbeTimer();
      return snapshot();
    }
    if (action === 'edit' && (globallyPaused() || !state.config.enabled)) {
      if (!old) throw Error(t('设备状态已经改变，请刷新。'));
      const device = contact(command.device, state.deviceId);
      if (old.deviceId !== device.deviceId) throw Error(t('无效请求。'));
      pruneOutgoingPairs(state);
      const pending = [...state.outgoingPairRequests.values()].filter(p => p.deviceId !== old.deviceId);
      validateList([...before.filter(d => d !== old), ...pending, device]);
      // 离线编辑只保存本地配置，不能把新地址标成已验证。
      const retained = device.addresses.includes(old.lastAddress);
      const entry = {
        ...device,
        paused: old.paused,
        verifiedAt: retained ? old.verifiedAt : 0,
        lastAddress: retained ? old.lastAddress : device.addresses[0],
      };
      state.devices.replace(before.map(d => (d === old ? entry : d)));
      probeCache.delete(old.deviceId);
      state.lastOkAddresses = [];
      state.peerBackoff.clear();
      return snapshot();
    }
    if (action === 'resume' && globallyPaused()) {
      if (!old) throw Error(t('设备状态已经改变，请刷新。'));
      // 全局暂停期间仅更新单设备偏好，不发起网络探测或连接；等全局「恢复同步」时生效。
      state.devices.replace(before.map(d => (d === old ? { ...d, paused: false } : d)));
      return snapshot();
    }
    const secret = state.passphrase;
    if (!state.config.enabled) throw Error(t('请先启用当前库同步。'));
    if (action === 'discover') {
      if (globallyPaused()) return snapshot();
      state.discoveryRequested = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        state.discoveryRequested = false;
        discovery();
      }, LAN_ANNOUNCE_TTL_MS).unref();
      discovery();
      state.discovery?.announceNow?.(true);
      return snapshot();
    }
    if (action === 'accept-request') {
      const req = id ? state.pairRequests.get(id) : undefined;
      if (!req) throw Error(t('设备请求已失效或已处理。'));
      if (old) {
        state.pairRequests.delete(req.deviceId);
        return snapshot();
      }
      const device = contact(req, state.deviceId);
      validateList([...before, device]);
      const startedAt = Date.now();
      const results = await Promise.allSettled(
        device.addresses.map(async address => {
          const t0 = Date.now();
          const info = await verifyDevice(address, device.deviceId, secret, signal, undefined, state.deviceId);
          return { ms: Math.max(1, Date.now() - t0), ...info };
        }),
      );
      signal.throwIfAborted();
      if (before !== state.devices.list() || state.passphrase !== secret || !state.config.enabled)
        throw Error(t('设备状态已经改变，请刷新。'));
      const success = results.findIndex(result => result.status === 'fulfilled');
      for (const result of results) {
        if (result.status === 'fulfilled') continue;
        const error = result.reason;
        if (error instanceof DeviceMismatch || error?.status === 421) throw error;
        if (success < 0 && error?.status === 401) throw Error(t('口令不一致（401）。'));
      }
      if (success < 0) throw Error(t('连接失败，请检查对端地址和网络。'));
      const now = Date.now();
      const probes: DeviceProbe[] = device.addresses.map((address, i) => {
        const res = results[i];
        if (res.status === 'fulfilled') {
          const { ms, pendingSend, pendingApply } = res.value;
          return {
            address,
            ok: true,
            at: now,
            ms,
            message: t('连接正常 · {0} ms', ms),
            ...(pendingSend != null && pendingApply != null ? { pendingSend, pendingApply } : {}),
          };
        }
        const err = res.reason;
        const msg =
          err instanceof DeviceMismatch || err?.status === 421
            ? err.message
            : err?.status === 401
              ? t('口令不一致（401）。')
              : t('未连接');
        return { address, ok: false, at: now, message: msg };
      });
      const entry = {
        ...device,
        paused: false,
        verifiedAt: now,
        lastAddress: device.addresses[success],
      };
      await sendPairMessage(
        entry.lastAddress,
        secret,
        {
          deviceId: state.deviceId,
          name: state.deviceName,
          port: state.config.port,
          addresses: localPairAddresses(state.config.port),
          ...(req.requestId
            ? { requestId: req.requestId, proof: makePairProof(secret, req.requestId, state.deviceId) }
            : {}),
          decision: 'accepted',
        },
        signal,
      );
      if (before !== state.devices.list() || state.passphrase !== secret || !state.config.enabled)
        throw Error(t('设备状态已经改变，请刷新。'));
      probeCache.set(device.deviceId, { probes, at: Math.max(now, startedAt), online: true });
      state.devices.replace([...before, entry]);
      state.pairRequests.delete(req.deviceId);
      state.outgoingPairRequests.delete(req.deviceId);
      state.cycleController?.abort();
      await state.activeSyncCycle;
      state.lastOkAddresses = [];
      state.peerBackoff.clear();
      syncProbeTimer();
      return snapshot();
    }
    if (!['add', 'edit', 'resume', 'verify'].includes(action)) throw Error(t('无效请求。'));
    pruneOutgoingPairs(state);
    if (action === 'add' && (old || (id && state.outgoingPairRequests.has(id)))) throw Error(t('该设备或地址已登记。'));
    if (action !== 'add' && (!old || (action === 'verify' && old.paused))) throw Error(t('设备状态已经改变，请刷新。'));
    const input = action === 'edit' || action === 'add' ? command.device : old;
    if (!input) throw Error(t('无效请求。'));
    const device = contact(input, state.deviceId);
    if (old && old.deviceId !== device.deviceId) throw Error(t('无效请求。'));
    const pendingList = [...state.outgoingPairRequests.values()].filter(o => o.deviceId !== device.deviceId);
    validateList([...before.filter(d => d !== old), ...pendingList, device]);
    const results = await Promise.allSettled(
      device.addresses.map(async address => {
        const t0 = Date.now();
        const info = await verifyDevice(address, device.deviceId, secret, signal, undefined, state.deviceId);
        return { ms: Math.max(1, Date.now() - t0), ...info };
      }),
    );
    signal.throwIfAborted();
    if (before !== state.devices.list() || state.passphrase !== secret || !state.config.enabled)
      throw Error(t('设备状态已经改变，请刷新。'));
    const success = results.findIndex(result => result.status === 'fulfilled');
    for (const result of results) {
      if (result.status === 'fulfilled') continue;
      const error = result.reason;
      if (error instanceof DeviceMismatch || error?.status === 421) throw error;
      if (success < 0 && error?.status === 401) throw Error(t('口令不一致（401）。'));
    }
    if (success < 0) throw Error(t('连接失败，请检查对端地址和网络。'));
    const now = Date.now();
    const paused = action === 'edit' && !!old?.paused;
    const probes: DeviceProbe[] = device.addresses.map((address, i) => {
      const res = results[i];
      if (res.status === 'fulfilled') {
        const { ms, pendingSend, pendingApply } = res.value;
        return {
          address,
          ok: true,
          at: now,
          ms,
          message: t('连接正常 · {0} ms', ms),
          ...(pendingSend != null && pendingApply != null ? { pendingSend, pendingApply } : {}),
        };
      }
      const err = res.reason;
      const msg =
        err instanceof DeviceMismatch || err?.status === 421
          ? err.message
          : err?.status === 401
            ? t('口令不一致（401）。')
            : t('未连接');
      return { address, ok: false, at: now, message: msg };
    });
    if (action === 'add') {
      const incoming = state.pairRequests.get(device.deviceId);
      if (incoming) {
        await sendPairMessage(
          device.addresses[success],
          secret,
          {
            deviceId: state.deviceId,
            name: state.deviceName,
            port: state.config.port,
            addresses: localPairAddresses(state.config.port),
            ...(incoming.requestId
              ? { requestId: incoming.requestId, proof: makePairProof(secret, incoming.requestId, state.deviceId) }
              : {}),
            decision: 'accepted',
          },
          signal,
        );
        if (before !== state.devices.list() || state.passphrase !== secret || !state.config.enabled)
          throw Error(t('设备状态已经改变，请刷新。'));
        probeCache.set(device.deviceId, { probes, at: now, online: true });
        state.devices.replace([
          ...before,
          { ...device, paused: false, verifiedAt: now, lastAddress: device.addresses[success] },
        ]);
        state.pairRequests.delete(device.deviceId);
        state.cycleController?.abort();
        await state.activeSyncCycle;
        state.lastOkAddresses = [];
        state.peerBackoff.clear();
        syncProbeTimer();
        return snapshot();
      }
      const requestId = randomUUID();
      const sent: OutgoingPairState = {
        requestId,
        deviceId: device.deviceId,
        name: device.name,
        addresses: device.addresses,
        lastAddress: device.addresses[success],
        verifiedAt: now,
        sentAt: now,
        expiresAt: now + PAIR_OUTGOING_TTL_MS,
        secret,
        probes,
      };
      state.outgoingPairRequests.set(device.deviceId, sent);
      let reply: PairResponse;
      try {
        reply = await sendPairMessage(
          sent.lastAddress,
          secret,
          {
            deviceId: state.deviceId,
            name: state.deviceName,
            port: state.config.port,
            addresses: localPairAddresses(state.config.port),
            requestId,
            decision: 'request',
          },
          signal,
        );
      } catch (error) {
        if (state.outgoingPairRequests.get(device.deviceId) === sent)
          state.outgoingPairRequests.delete(device.deviceId);
        const status = (error as { status?: number })?.status;
        if (status === 421) throw error;
        if (status === 401) throw Error(t('口令不一致（401）。'));
        throw Error(t('连接失败，请检查对端地址和网络。'));
      }
      if (
        reply?.accepted === true &&
        reply?.requestId === requestId &&
        verifyPairProof(secret, requestId, device.deviceId, reply.proof)
      ) {
        if (state.outgoingPairRequests.get(device.deviceId) === sent) {
          promoteOutgoingPair(state, sent);
          probeCache.set(device.deviceId, { probes, at: now, online: true });
          state.cycleController?.abort();
          await state.activeSyncCycle;
          state.lastOkAddresses = [];
          state.peerBackoff.clear();
          syncProbeTimer();
        }
      }
      return snapshot();
    }
    if (paused) {
      probeCache.delete(device.deviceId);
    } else {
      probeCache.set(device.deviceId, { probes, at: now, online: true });
    }
    const entry = {
      ...device,
      paused,
      verifiedAt: now,
      lastAddress: device.addresses[success],
    };
    state.devices.replace(old ? before.map(d => (d === old ? entry : d)) : [...before, entry]);
    state.pairRequests.delete(entry.deviceId);
    state.cycleController?.abort();
    await state.activeSyncCycle;
    state.lastOkAddresses = [];
    state.peerBackoff.clear();
    syncProbeTimer();
    return snapshot();
  });
  return () => {
    state.pairRequests.clear();
    state.outgoingPairRequests.clear();
    state.pairNotices.length = 0;
    state.nudgeDeviceProbe = undefined;
    state.onGlobalPauseChanged = undefined;
    clearTimeout(timer);
    stopProber();
    controller.abort();
  };
}
