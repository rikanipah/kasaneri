/** 规范设备地址，构造签名同步请求并枚举本机地址。 */

import { callRustDomain } from '../../core/rust-core';
import { CATEGORY_HEADER, categoryError, syncCategory } from './app-category';
import { networkInterfaces } from 'node:os';
import { SYNC_PROTOCOL_HEADER, signedSyncHeaders, syncToken } from './request-auth';
import { syncTraffic } from './traffic';

export type SyncPeer = { name: string; address: string; paused?: boolean };
export function normalizePeers(input: unknown): SyncPeer[] {
  return callRustDomain<SyncPeer[]>('normalizePeers', { input });
}

let cachedLocalAddressesAt = 0;
let cachedLocalAddresses: Array<{ address: string; kind: string }> = [];

function classifyInterfaceKind(name: string, address: string): string {
  const lower = name.toLowerCase();
  if (/wi-?fi|wlan|wireless|无线/.test(lower)) return 'WLAN';
  if (/ethernet|以太网|^eth\d|^en\d|^enp|^eno/.test(lower)) return '以太网';
  const parts = address.split('.').map(Number);
  const isCgnat = parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
  if (isCgnat || /vpn|wireguard|tun|tap|utun|zerotier|clash|mihomo|sing-box/.test(lower)) return 'VPN';
  if (/vmware|vmnet|virtual|vbox|hyper-v|vethernet|wsl|docker|br-/.test(lower)) return '虚拟网络';
  return '局域网';
}

export function localAddresses(): Array<{ address: string; kind: string }> {
  const now = Date.now();
  if (now - cachedLocalAddressesAt < 3_000) {
    return cachedLocalAddresses.map(item => ({ ...item }));
  }
  const result: Array<{ address: string; kind: string }> = [];
  const interfaces = networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue;
      result.push({ address: entry.address, kind: classifyInterfaceKind(name, entry.address) });
    }
  }
  cachedLocalAddresses = result;
  cachedLocalAddressesAt = now;
  return result.map(item => ({ ...item }));
}

export function syncPeerPost(base: string, passphrase: string, peerId?: string, category = syncCategory()) {
  const origin = /^https?:\/\//.test(base) ? base.replace(/\/+$/, '') : 'http://' + base.replace(/\/+$/, '');
  let protocol: 'current' | 'legacy' | undefined;
  const record = syncTraffic.sender(peerId);
  let checked = false;
  return async (path: string, body: unknown, signal?: AbortSignal) => {
    const text = JSON.stringify(body);

    const deadline = signal ?? AbortSignal.timeout(path === '/sync/ping' ? 10000 : 45000);
    if (category && !checked) {
      // 配对消息、共享邀请和库内容不能先发给尚未确认类别的旧端。
      const probe = await fetch(origin + '/sync/category', {
        method: 'OPTIONS',
        headers: { [CATEGORY_HEADER]: category },
        signal: deadline,
        redirect: 'error',
      });
      await probe.body?.cancel();
      if (probe.status !== 204 || probe.headers.get(CATEGORY_HEADER) !== category) throw categoryError();
      checked = true;
    }
    const send = (headers: Record<string, string>) =>
      fetch(origin + path, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(category ? { [CATEGORY_HEADER]: category } : {}),
          ...headers,
        },
        body: text,
        signal: deadline,
        redirect: 'error',
      });
    const legacyHeaders: Record<string, string> = passphrase
      ? { 'x-sync-token': syncToken(passphrase, 'POST', path, text) }
      : {};
    let response: Response;
    try {
      response = await send(protocol === 'legacy' ? legacyHeaders : signedSyncHeaders(passphrase, 'POST', path, text));
    } catch (error) {
      throw Object.assign(error instanceof Error ? error : Error(String(error)), { path });
    }
    if (response.status === 421 || (category && response.headers.get(CATEGORY_HEADER) !== category)) {
      await response.body?.cancel();
      throw categoryError();
    }
    if (response.headers.get(SYNC_PROTOCOL_HEADER) === '2') protocol = 'current';
    if (!category && protocol === undefined && response.status === 401) {
      await response.body?.cancel();
      response = await send(legacyHeaders);
      if (response.ok) protocol = 'legacy';
    }
    if (!response.ok)
      throw Object.assign(Error(path + ' → HTTP ' + response.status), { status: response.status, path });
    const reply = await response.json();
    if (path !== '/sync/health' && path !== '/sync/share') {
      const length = response.headers.get('content-length');
      record(length && /^\d+$/.test(length) ? Number(length) : null, Buffer.byteLength(text));
    }
    return reply;
  };
}
