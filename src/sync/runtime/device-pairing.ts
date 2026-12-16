/** 按本机保存配对设备。发现结果仅供选择，登记或重连均须对端确认身份。 */
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { IpcMain } from 'electron';
import { t } from '../../core/i18n';
import type { DeviceCommand, DeviceContact, DeviceOverview, PairedDevice, ShareRoute } from '../../core/model';
import { deviceProof, LAN_ANNOUNCE_TTL_MS, syncPeerPost, syncTraffic } from '../auth-transport';
import type { RuntimeState } from './state-store';

class DeviceMismatch extends Error {}
const librarySyncAllowed = (state: RuntimeState) => state.deps.isLibrarySyncEnabled?.() ?? true;

function invalid(): never {
  throw Error(t('请输入设备名和 1 至 8 个主机名或 IP 地址，端口可选。'));
}

export function deviceAddress(value: string): string {
  if (typeof value !== 'string') invalid();
  const match = /^(?:(https?):\/\/)?(\[[a-f0-9:]+\]|[a-z0-9][a-z0-9.-]*)(?::(\d{1,5}))?\/?$/i.exec(value.trim());
  if (!match || value.length > 300) invalid();
  const port = Number(match[3] ?? 38641);
  if (!port || port > 65535) invalid();
  const prefix = match[1]?.toLowerCase() === 'https' ? 'https://' : '';
  try {
    const host = new URL('http://' + match[2]).hostname;
    return prefix + host + ':' + port;
  } catch {
    return invalid();
  }
}

function contact(input: DeviceContact, local: string): DeviceContact {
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

function validateList(devices: DeviceContact[]) {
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
  // 地址曾绑定身份后，移除设备也不能令旧配置自动退回未核对模式。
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
      const tmp = file + '.' + process.pid + '.tmp';
      const updated = new Map(pins);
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
) {
  const challenge = randomUUID();
  signal.throwIfAborted();
  const request = new AbortController();
  const abort = () => request.abort();
  const timer = setTimeout(abort, 5000).unref();
  signal.addEventListener('abort', abort, { once: true });
  const result = await syncPeerPost(address, secret)('/sync/health', { challenge, share }, request.signal).finally(
    () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    },
  );
  if (result?.deviceId && result.deviceId !== id) throw new DeviceMismatch(t('设备标识与对端不匹配，已拒绝连接。'));
  if (
    !secret ||
    result?.deviceId !== id ||
    typeof result?.proof !== 'string' ||
    !/^[a-f0-9]{64}$/.test(result.proof) ||
    !timingSafeEqual(Buffer.from(result.proof, 'hex'), Buffer.from(deviceProof(secret, challenge, id), 'hex'))
  )
    throw new DeviceMismatch(t('对端无法完成身份核对，请检查版本和同步口令。'));
}

export function registerDeviceIpc(ipc: Pick<IpcMain, 'handle'>, state: RuntimeState, discovery: () => void) {
  const controller = new AbortController();
  const signal = controller.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const snapshot = (): DeviceOverview => {
    const paired = state.devices.list();
    const discovered = (state.discovery?.snapshot() ?? [])
      .filter(
        peer =>
          Date.now() - peer.at <= LAN_ANNOUNCE_TTL_MS &&
          peer.deviceId !== state.deviceId &&
          !paired.some(item => item.deviceId === peer.deviceId),
      )
      .map(peer => ({
        deviceId: peer.deviceId,
        name: peer.name,
        addresses: peer.addresses.slice(0, 8).map(ip => ip + ':' + peer.port),
      }));
    return {
      paired: paired.map(device => ({ ...device, traffic: syncTraffic.read(device.deviceId) })),
      discovered,
      discovering: !!state.discovery,
    };
  };
  ipc.handle('sync:devices', async (event, command: DeviceCommand) => {
    if (!state.deps.isSyncWindow?.(event.sender) || !command) throw Error(t('无效请求。'));
    signal.throwIfAborted();
    const { action } = command;
    if (action === 'list') return snapshot();
    const before = state.devices.list();
    const draft = 'device' in command ? command.device : undefined;
    const id = 'deviceId' in command ? command.deviceId : draft?.deviceId;
    const old = before.find(d => d.deviceId === id);
    if (action === 'pause' || action === 'remove') {
      if (!old) throw Error(t('设备状态已经改变，请刷新。'));
      if (action === 'remove') state.shares.removeDevice(old.deviceId);
      state.devices.replace(
        action === 'pause' ? before.map(d => (d === old ? { ...d, paused: true } : d)) : before.filter(d => d !== old),
      );
      if (action === 'remove') syncTraffic.forget(old.deviceId);
      state.cycleController?.abort();
      await state.activeSyncCycle;
      state.lastOkAddresses = [];
      return snapshot();
    }
    const secret = state.passphrase;
    if (!state.config.enabled || !secret || !librarySyncAllowed(state))
      throw Error(t('请先启用当前库同步并设置两端相同的同步口令。'));
    if (action === 'discover') {
      state.discoveryRequested = true;
      clearTimeout(timer);
      timer = setTimeout(() => {
        state.discoveryRequested = false;
        discovery();
      }, LAN_ANNOUNCE_TTL_MS).unref();
      discovery();
      return snapshot();
    }
    if (!['add', 'edit', 'resume', 'verify'].includes(action)) throw Error(t('无效请求。'));
    if (action === 'add' && old) throw Error(t('该设备或地址已登记。'));
    if (action !== 'add' && (!old || (action === 'verify' && old.paused))) throw Error(t('设备状态已经改变，请刷新。'));
    const input = action === 'edit' || action === 'add' ? command.device : old;
    if (!input) throw Error(t('无效请求。'));
    const device = contact(input, state.deviceId);
    if (old && old.deviceId !== device.deviceId) throw Error(t('无效请求。'));
    validateList([...before.filter(d => d !== old), device]);
    const results = await Promise.allSettled(
      device.addresses.map(address => verifyDevice(address, device.deviceId, secret, signal)),
    );
    signal.throwIfAborted();
    if (
      before !== state.devices.list() ||
      state.passphrase !== secret ||
      !state.config.enabled ||
      !librarySyncAllowed(state)
    )
      throw Error(t('设备状态已经改变，请刷新。'));
    const success = results.findIndex(result => result.status === 'fulfilled');
    for (const result of results) {
      if (result.status === 'fulfilled') continue;
      const error = result.reason;
      if (error instanceof DeviceMismatch) throw error;
      if (success < 0 && error?.status === 401) throw Error(t('口令不一致（401）。'));
    }
    if (success < 0) throw Error(t('连接失败，请检查对端地址和网络。'));
    const entry = {
      ...device,
      paused: action === 'edit' && !!old?.paused,
      verifiedAt: Date.now(),
      lastAddress: device.addresses[success],
    };
    state.devices.replace(old ? before.map(d => (d === old ? entry : d)) : [...before, entry]);
    state.cycleController?.abort();
    await state.activeSyncCycle;
    state.lastOkAddresses = [];
    state.peerBackoff.clear();
    return snapshot();
  });
  return () => {
    clearTimeout(timer);
    controller.abort();
  };
}
