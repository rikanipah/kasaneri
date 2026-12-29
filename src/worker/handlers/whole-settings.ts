/** Worker 同步设置接收的整套快照入口，兼容旧逐键快照批次。 */
import type { SettingsReceiveResult } from '../../core/model';
import type { UnknownObject } from '../../data/contracts';

type WholeReceiver = {
  receiveSyncedSettings(incoming: unknown[], peer?: string, deviceId?: string): SettingsReceiveResult;
};

export function receiveSettings(
  repo: WholeReceiver & {
    deckSync: { receive(items: unknown[], peer?: string, deviceId?: string): SettingsReceiveResult };
  },
  body: UnknownObject,
): SettingsReceiveResult {
  const peer = String(body.peer || '');
  const deviceId = body.deviceId ? String(body.deviceId) : undefined;
  if (body.whole !== undefined) return repo.receiveSyncedSettings(body.whole as unknown[], peer, deviceId);
  const snapshots = Array.isArray(body.snapshots) ? body.snapshots : [];
  return body.deckSettings === 1
    ? repo.deckSync.receive(snapshots, peer, deviceId)
    : repo.receiveSyncedSettings(snapshots, peer, deviceId);
}
