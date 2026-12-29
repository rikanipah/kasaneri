/** 配对设备账本、地址校验、身份挑战核对与在线探测状态机。 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { t } from '../../core/i18n';
import { callRustDomain } from '../../core/rust-core';
import type { DeviceContact, DeviceOverview, DeviceProbe, PairedDevice, ShareRoute } from '../../core/model';
import {
  deviceProof,
  defaultSyncPort,
  LAN_ANNOUNCE_TTL_MS,
  type PairMessagePayload,
  type PairResponse,
  syncPeerPost,
  syncTraffic,
} from '../auth-transport';
import { handleIncomingPairRequest, isPeerAddressRecorded, pruneOutgoingPairs } from './pair-handshake';
import type { RuntimeState } from './state-store';

export class DeviceMismatch extends Error {}

function invalid(): never {
  throw Error(t('请输入设备名和 1 至 8 个主机名或 IP 地址，端口可选。'));
}

export function deviceAddress(value: string): string {
  if (typeof value !== 'string') invalid();
  const match = /^(?:(https?):\/\/)?(\[[a-f0-9:]+\]|[a-z0-9][a-z0-9.-]*)(?::(\d{1,5}))?\/?$/i.exec(value.trim());
  if (!match || value.length > 300) invalid();
  const port = Number(match[3] ?? defaultSyncPort());
  if (!port || port > 65535) invalid();
  const prefix = match[1]?.toLowerCase() === 'https' ? 'https://' : '';
  try {
    const host = new URL('http://' + match[2]).hostname;
    return prefix + host + ':' + port;
  } catch {
    return invalid();
  }
}

export function contact(input: DeviceContact, local: string): DeviceContact {
  const id = input?.deviceId;
  if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id) || id === local)
    throw Error(t('请输入有效的设备标识，不能使用本机标识。'));
  if (
    typeof input.name !== 'string' ||
    !input.name.trim() ||
    input.name.length > 80 ||
    !Array.isArray(input.addresses) ||
    !input.addresses.length ||
    input.addresses.length > 8
  )
    invalid();
  return { deviceId: id, name: input.name.trim(), addresses: [...new Set(input.addresses.map(deviceAddress))] };
}

export function validateList(devices: DeviceContact[]) {
  const ids = new Set<string>();
  const addresses = new Set<string>();
  for (const item of devices) {
    if (ids.has(item.deviceId) || item.addresses.some(a => addresses.has(a))) throw Error(t('该设备或地址已登记。'));
    ids.add(item.deviceId);
    for (const address of item.addresses) addresses.add(address);
  }
}

export function createDeviceBook(dir: string, local: string, changed?: () => void) {
  const file = join(dir, 'sync-devices.json');
  let devices: PairedDevice[] = [];
  // 已配对期间按地址固定设备标识；用户主动移除设备或删除旧地址时释放对应 pin。
  let pins = new Map<string, string>();
  if (existsSync(file)) {
    try {
      const stored = JSON.parse(readFileSync(file, 'utf8')) as {
        schemaVersion: number;
        devices: PairedDevice[];
        pins: [string, string][];
      };
      if (stored.schemaVersion !== 1 || !Array.isArray(stored.devices)) invalid();
      devices = stored.devices.map(item => {
        const entry = contact(item, local);
        if (
          typeof item.paused !== 'boolean' ||
          !Number.isFinite(item.verifiedAt) ||
          !entry.addresses.includes(item.lastAddress)
        )
          invalid();
        return { ...entry, paused: item.paused, verifiedAt: item.verifiedAt, lastAddress: item.lastAddress };
      });
      validateList(devices);
      if (!Array.isArray(stored.pins)) invalid();
      for (const [address, id] of stored.pins) {
        if (deviceAddress(address) !== address || typeof id !== 'string' || !id) invalid();
        pins.set(address, id);
      }
      for (const item of devices)
        for (const address of item.addresses) if (pins.get(address) !== item.deviceId) invalid();
    } catch {
      throw Error(t('设备记录损坏，已保留原文件。'));
    }
  }
  return {
    list: () => devices,
    pinnedId(address: string) {
      try {
        return pins.get(deviceAddress(address));
      } catch {
        return undefined;
      }
    },
    replace(next: PairedDevice[]) {
      validateList(next);
      // 已占用名称优先，不因编辑项排在前面而改动其他设备，也不在探测时重排旧记录。
      const previous = new Map(devices.map(item => [item.deviceId, item.name]));
      const unchanged = (item: PairedDevice) => previous.get(item.deviceId) === item.name;
      const existing = next.filter(unchanged).map(item => item.name);
      next = next.map(item => {
        if (unchanged(item)) return item;
        const name = callRustDomain<string>('uniqueName', { desired: item.name, existing, maxLength: 80 });
        existing.push(name);
        return name === item.name ? item : { ...item, name };
      });
      const tmp = file + '.' + process.pid + '.tmp';
      const updated = new Map<string, string>();
      for (const item of next)
        for (const address of item.addresses) {
          const prior = updated.get(address);
          if (prior && prior !== item.deviceId) throw Error(t('该设备或地址已登记。'));
          updated.set(address, item.deviceId);
        }
      writeFileSync(tmp, JSON.stringify({ schemaVersion: 1, devices: next, pins: [...updated] }, null, 2), 'utf8');
      renameSync(tmp, file);
      pins = updated;
      devices = next;
      changed?.();
    },
  };
}

export async function verifyDevice(
  address: string,
  id: string,
  secret: string,
  signal: AbortSignal,
  share?: ShareRoute,
  fromDeviceId?: string,
): Promise<{ pendingSend?: number; pendingApply?: number }> {
  const challenge = randomUUID();
  signal.throwIfAborted();
  const request = new AbortController();
  const abort = () => request.abort();
  const timer = setTimeout(abort, 5000).unref();
  signal.addEventListener('abort', abort, { once: true });
  const result = await syncPeerPost(address, secret)(
    '/sync/health',
    { challenge, share, ...(fromDeviceId ? { fromDeviceId } : {}) },
    request.signal,
  ).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  });
  if (result?.deviceId && result.deviceId !== id) throw new DeviceMismatch(t('设备标识与对端不匹配，已拒绝连接。'));
  if (
    result?.deviceId !== id ||
    typeof result?.proof !== 'string' ||
    !/^[a-f0-9]{64}$/.test(result.proof) ||
    !timingSafeEqual(Buffer.from(result.proof, 'hex'), Buffer.from(deviceProof(secret, challenge, id), 'hex'))
  )
    throw new DeviceMismatch(t('对端无法完成身份核对，请检查版本和同步口令。'));
  const pendingSend =
    typeof result?.pendingSend === 'number' && Number.isSafeInteger(result.pendingSend) && result.pendingSend >= 0
      ? result.pendingSend
      : undefined;
  const pendingApply =
    typeof result?.pendingApply === 'number' && Number.isSafeInteger(result.pendingApply) && result.pendingApply >= 0
      ? result.pendingApply
      : undefined;
  return { pendingSend, pendingApply };
}

export function receivePairRequest(
  state: RuntimeState,
  payload: PairMessagePayload,
  remoteIp: string,
): Promise<PairResponse> {
  return handleIncomingPairRequest(
    state,
    payload,
    remoteIp,
    async (address, id, secret, signal) => {
      await verifyDevice(address, id, secret, signal);
    },
    deviceAddress,
  );
}

const OFFLINE_PROBE_INTERVAL_MS = 3_000;
const ONLINE_PROBE_INTERVAL_MS = 10_000;
const PROBE_MIN_GAP_MS = 2_000;

export function createDeviceProber(state: RuntimeState, signal: AbortSignal) {
  const probeCache = new Map<string, { probes: DeviceProbe[]; at: number; online: boolean; running?: Promise<void> }>();
  const globallyPaused = () => Boolean(state.deps.isGlobalPaused?.());

  const probeAddress = async (address: string, deviceId: string, secret: string): Promise<DeviceProbe> => {
    const started = Date.now();
    try {
      const info = await verifyDevice(address, deviceId, secret, signal, undefined, state.deviceId);
      const ms = Math.max(1, Date.now() - started);
      return {
        address,
        ok: true,
        at: Date.now(),
        ms,
        message: t('连接正常 · {0} ms', ms),
        ...(info.pendingSend != null && info.pendingApply != null
          ? { pendingSend: info.pendingSend, pendingApply: info.pendingApply }
          : {}),
      };
    } catch (error) {
      const status = (error as { status?: number })?.status;
      const message =
        error instanceof DeviceMismatch || (status === 421 && error instanceof Error)
          ? error.message
          : status === 401
            ? t('口令不一致（401）。')
            : t('未连接');
      return { address, ok: false, at: Date.now(), message };
    }
  };

  const probeOne = (device: PairedDevice, force = false) => {
    if (signal.aborted || !state.config.enabled || device.paused || globallyPaused()) return;
    const prev = probeCache.get(device.deviceId);
    if (prev?.running) return;
    const minGap = force ? PROBE_MIN_GAP_MS : prev?.online ? ONLINE_PROBE_INTERVAL_MS : OFFLINE_PROBE_INTERVAL_MS;
    if (prev && Date.now() - prev.at < minGap) return;
    const secret = state.passphrase;
    const entry = prev ?? { probes: [], at: 0, online: false };
    probeCache.set(device.deviceId, entry);
    const task = Promise.all(device.addresses.map(address => probeAddress(address, device.deviceId, secret)))
      .then(probes => {
        if (signal.aborted || globallyPaused()) {
          probeCache.delete(device.deviceId);
          return;
        }
        const current = state.devices.list().find(d => d.deviceId === device.deviceId);
        if (!current || current.paused) {
          probeCache.delete(device.deviceId);
          return;
        }
        const okProbe = probes.find(p => p.ok);
        const wasOnline = entry.online;
        const now = Date.now();
        probeCache.set(device.deviceId, { probes, at: now, online: Boolean(okProbe) });
        if (okProbe) {
          if (!wasOnline) {
            state.resendPendingShares?.(device.deviceId);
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
      })
      .catch(() => {
        if (entry.running === task) entry.running = undefined;
      });
    entry.running = task;
  };

  const probeAll = (force = false) => {
    if (signal.aborted) return;
    if (!state.config.enabled || globallyPaused()) {
      probeCache.clear();
      return;
    }
    const paired = state.devices.list();
    const activeIds = new Set(paired.filter(d => !d.paused).map(d => d.deviceId));
    for (const id of [...probeCache.keys()]) {
      if (!activeIds.has(id)) probeCache.delete(id);
    }
    for (const device of paired) {
      if (!device.paused) probeOne(device, force);
    }
  };

  state.nudgeDeviceProbe = (remoteDeviceId, remoteIp) => {
    if (signal.aborted || !state.config.enabled || globallyPaused()) return;
    const paired = state.devices.list();
    const match = paired.find(
      d =>
        !d.paused &&
        ((remoteDeviceId && d.deviceId === remoteDeviceId) ||
          (remoteIp && d.addresses.some(a => a.replace(/^https?:\/\//i, '').split(':')[0] === remoteIp))),
    );
    if (!match) return;
    const prev = probeCache.get(match.deviceId);
    if (!prev?.online) {
      // 对端刚刚主动联系或广播上线，立即反向探测，消除双端在线状态延迟。
      if (prev) prev.at = 0;
      probeOne(match, true);
    } else if (state.shares.queued()) {
      void state.retryShares?.();
    }
  };

  let probeTimer: ReturnType<typeof setInterval> | undefined;
  let initialProbeTimer: ReturnType<typeof setTimeout> | undefined;

  const syncProbeTimer = () => {
    const shouldPoll =
      !signal.aborted && state.config.enabled && !globallyPaused() && state.devices.list().some(d => !d.paused);
    if (shouldPoll && !probeTimer) {
      probeTimer = setInterval(() => probeAll(false), OFFLINE_PROBE_INTERVAL_MS).unref();
    } else if (!shouldPoll && probeTimer) {
      clearInterval(probeTimer);
      probeTimer = undefined;
    }
  };

  state.onGlobalPauseChanged = paused => {
    if (paused) probeCache.clear();
    else {
      probeAll(true);
      state.resendPendingShares?.();
    }
    syncProbeTimer();
  };

  if (state.devices.list().some(d => !d.paused) && state.config.enabled && !globallyPaused()) {
    initialProbeTimer = setTimeout(() => probeAll(true), 300).unref();
    syncProbeTimer();
  }

  const snapshot = (): DeviceOverview => {
    pruneOutgoingPairs(state);
    const paired = state.devices.list();
    const outgoing = [...state.outgoingPairRequests.values()].sort((a, b) => b.sentAt - a.sentAt);
    const recordedIds = new Set([...paired.map(d => d.deviceId), ...outgoing.map(o => o.deviceId)]);
    const recordedAddresses = [
      ...paired.flatMap(d => d.addresses),
      ...outgoing.flatMap(o => o.addresses),
      ...state.config.peers.map(p => p.address),
    ];
    for (const id of [...state.pairRequests.keys()]) {
      if (paired.some(d => d.deviceId === id)) state.pairRequests.delete(id);
    }
    const discovered = (state.discovery?.snapshot() ?? [])
      .filter(
        peer =>
          Date.now() - peer.at <= LAN_ANNOUNCE_TTL_MS &&
          peer.deviceId !== state.deviceId &&
          !recordedIds.has(peer.deviceId) &&
          !isPeerAddressRecorded(recordedAddresses, peer.addresses, peer.port),
      )
      .map(peer => ({
        deviceId: peer.deviceId,
        name: peer.name,
        addresses: peer.addresses.slice(0, 8).map(ip => ip + ':' + peer.port),
      }));
    const requests = [...state.pairRequests.values()].sort((a, b) => b.receivedAt - a.receivedAt);
    return {
      paired: paired.map(device => ({
        ...device,
        traffic: syncTraffic.read(device.deviceId),
        probing: !!probeCache.get(device.deviceId)?.running,
        probes: device.paused || globallyPaused() ? undefined : probeCache.get(device.deviceId)?.probes,
      })),
      discovered,
      discovering: !!state.discovery,
      requests,
      outgoing: outgoing.map(item => ({
        deviceId: item.deviceId,
        name: item.name,
        addresses: item.addresses,
        sentAt: item.sentAt,
        expiresAt: item.expiresAt,
      })),
      notices: [...state.pairNotices],
    };
  };

  return {
    probeCache,
    globallyPaused,
    probeAddress,
    probeAll,
    syncProbeTimer,
    snapshot,
    stop: () => {
      if (initialProbeTimer) clearTimeout(initialProbeTimer);
      if (probeTimer) clearInterval(probeTimer);
    },
  };
}
