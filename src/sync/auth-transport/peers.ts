/** 规范设备地址，构造签名同步请求并枚举本机地址。 */
import { networkInterfaces } from 'node:os';
import { signedSyncHeaders, SYNC_PROTOCOL_HEADER, syncToken } from './request-auth';

export type SyncPeer = { name: string; address: string };
export function normalizePeers(input: unknown): SyncPeer[] {
  if (!Array.isArray(input)) return [];
  return input
    .slice(0, 50)
    .map((item: any) =>
      typeof item === 'string'
        ? { name: item, address: item }
        : { name: String(item?.name || item?.address || ''), address: String(item?.address || '') },
    )
    .filter(peer => peer.address);
}

export function localAddresses(): Array<{ address: string; kind: string }> {
  const result: Array<{ address: string; kind: string }> = [];
  const interfaces = networkInterfaces();
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      const tailscale = /^100\.(6[4-9]|[7-9]\d|1[0-1]\d|12[0-7])\./.test(entry.address);
      result.push({ address: entry.address, kind: tailscale ? 'Tailscale' : name });
    }
  }
  return result;
}

export function syncPeerPost(base: string, passphrase: string) {
  const origin = /^https?:\/\//.test(base) ? base.replace(/\/+$/, '') : 'http://' + base.replace(/\/+$/, '');
  let protocol: 'current' | 'legacy' | undefined;
  return async (path: string, body: unknown, signal?: AbortSignal) => {
    const text = JSON.stringify(body);

    const deadline = signal ?? AbortSignal.timeout(path === '/sync/ping' ? 10000 : 45000);
    const send = (headers: Record<string, string>) =>
      fetch(origin + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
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
    if (response.headers.get(SYNC_PROTOCOL_HEADER) === '2') protocol = 'current';
    if (protocol === undefined && response.status === 401) {
      await response.body?.cancel();
      response = await send(legacyHeaders);
      if (response.ok) protocol = 'legacy';
    }
    if (!response.ok)
      throw Object.assign(Error(path + ' → HTTP ' + response.status), { status: response.status, path });
    return response.json();
  };
}
