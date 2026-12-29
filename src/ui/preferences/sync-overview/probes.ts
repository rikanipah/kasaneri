/** 设备探测与成功握手的稳定性判断。 */
import { t } from '../../../core/i18n';
import type { DeviceProbe, PairedDevice, SyncState } from '../../../core/model';

const HANDSHAKE_WINDOW_MS = 600_000;

/** 探测失败不覆盖 10 分钟内的成功握手：忽略成功握手之后的失败探测，并保留该次成功结果。 */
export function connectionProbes(
  device: Pick<PairedDevice, 'addresses' | 'probes' | 'verifiedAt' | 'lastAddress'>,
  state: Pick<SyncState, 'status'>,
  now = Date.now(),
): DeviceProbe[] {
  const probes = device.probes ?? [];
  const peerAt = Math.max(
    0,
    ...(state.status.peers ?? [])
      .filter(peer => peer.ok && device.addresses.includes(peer.address))
      .map(peer => peer.at),
  );
  const verifiedAt = device.verifiedAt || 0;
  const lastOk = Math.max(verifiedAt, peerAt, ...probes.filter(probe => probe.ok).map(probe => probe.at));
  if (!lastOk || now - lastOk >= HANDSHAKE_WINDOW_MS) return probes;
  const kept = probes.filter(probe => probe.ok || probe.at < lastOk);
  if (kept.some(probe => probe.ok && now - probe.at < HANDSHAKE_WINDOW_MS)) return kept;
  if (peerAt && now - peerAt < HANDSHAKE_WINDOW_MS) return kept;
  if (!device.lastAddress || !device.addresses.includes(device.lastAddress)) return kept;
  return [...kept, { address: device.lastAddress, ok: true, at: lastOk, message: t('最近连接成功') }];
}

