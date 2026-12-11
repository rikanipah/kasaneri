import { createSocket, type Socket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

/**
 * 局域网对端自动发现（UDP 广播）：
 * 每 30 秒向局域网广播一次「我是谁、我的同步端口、我的地址」，收到别人的广播就记下来。
 * 目的：对端地址是手填的静态 IP，DHCP 换租约之后就永久失联；有了广播，地址可以自己长回来。
 */
export const LAN_DISCOVERY_PORT = 38642;
export const LAN_ANNOUNCE_INTERVAL_MS = 30_000;

export const LAN_ANNOUNCE_TTL_MS = 90_000;

export const LAN_CACHE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export type LanAnnounce = { deviceId: string; name: string; port: number; addresses: string[] };
export type LanPeer = LanAnnounce & { at: number };

const APP_TAG = 'kasaneri';

export function isVirtualInterface(name: string): boolean {
  return /vmware|vmnet|virtualbox|vboxnet|vethernet|wsl|hyper-v|docker|virbr|flclash|mihomo|clash|utun|^br-|^veth/i.test(
    name,
  );
}

function dedupePeersByIdentity(peers: Map<string, LanPeer>, preferredId?: string): void {
  const sorted = [...peers.values()].sort((a, b) => {
    if (b.at !== a.at) return b.at - a.at;
    if (preferredId) {
      if (a.deviceId === preferredId) return -1;
      if (b.deviceId === preferredId) return 1;
    }
    return a.deviceId.localeCompare(b.deviceId);
  });
  const keptByIdentity = new Set<string>();
  for (const peer of sorted) {
    if (!peer.name) continue;
    const identity = `${peer.name}\0${peer.port}`;
    if (keptByIdentity.has(identity)) peers.delete(peer.deviceId);
    else keptByIdentity.add(identity);
  }
}

export function broadcastAddresses(interfaces = networkInterfaces()): string[] {
  const result = new Set<string>(['255.255.255.255']);
  for (const [name, list] of Object.entries(interfaces)) {
    if (isVirtualInterface(name)) continue;
    for (const item of list ?? []) {
      if (item.family !== 'IPv4' || item.internal) continue;
      const ip = item.address.split('.').map(Number);
      const mask = item.netmask.split('.').map(Number);
      if (ip.length !== 4 || mask.length !== 4) continue;
      const broadcast = ip.map((part, index) => (part & mask[index]) | (~mask[index] & 255));
      result.add(broadcast.join('.'));
    }
  }
  return [...result];
}

export function isLanAddress(address: string): boolean {
  const parts = address.split('.').map(Number);
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  if (a === 127 || a === 0) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

export function parseAnnounce(raw: string): LanAnnounce | null {
  let value: any;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || value.app !== APP_TAG || value.v !== 1) return null;
  const deviceId = typeof value.deviceId === 'string' ? value.deviceId : '';
  const port = Number(value.port);
  if (!deviceId || !Number.isSafeInteger(port) || port < 1 || port > 65535) return null;
  const addresses = Array.isArray(value.addresses)
    ? value.addresses.filter((item: unknown) => typeof item === 'string' && isLanAddress(item))
    : [];
  return { deviceId, name: typeof value.name === 'string' ? value.name : '', port, addresses };
}

export function loadDiscoveryCache(
  raw: string,
  retentionMs = LAN_CACHE_RETENTION_MS,
  now = Date.now(),
): Map<string, LanPeer> {
  const result = new Map<string, LanPeer>();
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== 'object') return result;
  for (const [deviceId, value] of Object.entries<any>(parsed)) {
    if (!value || !Number.isFinite(value.at) || now - value.at > retentionMs) continue;
    const port = Number(value.port);
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535) continue;
    const addresses = Array.isArray(value.addresses)
      ? value.addresses.filter((item: unknown) => typeof item === 'string' && isLanAddress(item))
      : [];
    if (!addresses.length) continue;
    result.set(deviceId, {
      deviceId,
      name: typeof value.name === 'string' ? value.name : '',
      port,
      addresses,
      at: Number(value.at),
    });
  }
  dedupePeersByIdentity(result);
  return result;
}

export function serializeDiscoveryCache(peers: Map<string, LanPeer>): string {
  const out: Record<string, unknown> = {};
  for (const [deviceId, peer] of peers)
    out[deviceId] = { name: peer.name, port: peer.port, addresses: peer.addresses, at: peer.at };
  return JSON.stringify(out);
}

export type LanDiscovery = {
  close: () => void;

  addressesFor: (deviceId: string) => string[];

  lastSeenAt: (deviceId: string) => number;
  snapshot: () => LanPeer[];
};

export function createLanDiscovery(options: {
  deviceId: string;
  name: () => string;
  port: () => number;
  onAnnounce?: (peer: LanPeer) => void;
  staticAddresses?: () => string[];

  unicastTargets?: () => string[];

  cacheFile?: string;
  retentionMs?: number;
}): LanDiscovery {
  const retention = options.retentionMs ?? LAN_CACHE_RETENTION_MS;
  const peers = new Map<string, LanPeer>();
  if (options.cacheFile && existsSync(options.cacheFile)) {
    try {
      for (const [id, peer] of loadDiscoveryCache(readFileSync(options.cacheFile, 'utf8'), retention))
        peers.set(id, peer);
    } catch {
      // 局域网缓存不存在或损坏时从空表启动
    }
  }
  const socket: Socket = createSocket({ type: 'udp4', reuseAddr: true });
  let closed = false;
  let timer: ReturnType<typeof setInterval> | undefined;
  let persistTimer: ReturnType<typeof setTimeout> | undefined;
  let dirty = false;

  const prune = () => {
    const now = Date.now();
    for (const [id, peer] of peers) if (now - peer.at > retention) peers.delete(id);
  };

  const persistNow = () => {
    persistTimer = undefined;
    if (!options.cacheFile || !dirty) return;
    dirty = false;
    try {
      const temp = options.cacheFile + '.tmp';
      writeFileSync(temp, serializeDiscoveryCache(peers), 'utf8');
      renameSync(temp, options.cacheFile);
    } catch {
      // 缓存写盘失败不影响实时 UDP 发现
    }
  };
  const schedulePersist = () => {
    dirty = true;
    if (persistTimer) return;
    persistTimer = setTimeout(persistNow, 5_000);
    persistTimer.unref?.();
  };

  const announce = () => {
    if (closed) return;
    const payload = Buffer.from(
      JSON.stringify({
        app: APP_TAG,
        v: 1,
        deviceId: options.deviceId,
        name: options.name(),
        port: options.port(),
        addresses: (options.staticAddresses?.() ?? []).filter(isLanAddress),
      }),
    );
    const targets = new Set<string>(broadcastAddresses());

    for (const address of options.unicastTargets?.() ?? []) if (isLanAddress(address)) targets.add(address);
    for (const address of targets) {
      try {
        socket.send(payload, 0, payload.length, LAN_DISCOVERY_PORT, address);
      } catch {
        // 单网口广播失败忽略，继续尝试其他广播地址
      }
    }
  };

  socket.on('message', (message, remote) => {
    const parsed = parseAnnounce(message.toString('utf8'));
    if (!parsed || parsed.deviceId === options.deviceId) return;

    const from = remote?.address && isLanAddress(remote.address) ? remote.address : '';
    const addresses = from ? [...new Set([from, ...parsed.addresses])] : parsed.addresses;
    const peer: LanPeer = { ...parsed, addresses, at: Date.now() };
    peers.set(peer.deviceId, peer);
    dedupePeersByIdentity(peers, peer.deviceId);
    schedulePersist();
    options.onAnnounce?.(peer);
  });
  socket.on('error', () => {});
  socket.bind({ port: LAN_DISCOVERY_PORT, exclusive: false });
  try {
    socket.setBroadcast(true);
  } catch {
    // 部分虚拟网卡或受限环境不支持广播标志
  }

  timer = setInterval(() => {
    prune();
    announce();
  }, LAN_ANNOUNCE_INTERVAL_MS);
  timer.unref?.();
  setTimeout(() => announce(), 2_000).unref?.();

  return {
    close: () => {
      closed = true;
      if (timer) clearInterval(timer);
      persistNow();
      try {
        socket.close();
      } catch {
        // 套接字已关闭时忽略重复关闭
      }
    },
    addressesFor: (deviceId: string) => {
      prune();
      const peer = peers.get(deviceId);
      return peer ? peer.addresses.map(address => `${address}:${peer.port}`) : [];
    },
    lastSeenAt: (deviceId: string) => peers.get(deviceId)?.at ?? 0,
    snapshot: () => {
      prune();
      return [...peers.values()].sort((a, b) => b.at - a.at);
    },
  };
}
