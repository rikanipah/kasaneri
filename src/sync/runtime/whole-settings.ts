/** 整套全局设置快照的传输辅助：结构判定、接收结果归一与整套优先交换。 */
import type { SettingsReceiveResult, SettingsSnapshot } from '../../core/model';

type ConflictKey = { local: Pick<SettingsSnapshot, 'key'> };
type WholeReply = {
  snapshots?: SettingsSnapshot[];
  received?: SettingsReceiveResult;
  whole?: unknown;
};
type Call = <T>(action: string, payload: unknown) => Promise<T>;
type Post = (path: string, body: unknown) => Promise<WholeReply>;
type Identity = { deviceName: string; deviceId: string };

type WholeSnapshotShape = {
  schema?: unknown;
  sourceDeviceId?: unknown;
  values?: unknown;
  versions?: unknown;
  version?: unknown;
};

function isWholeSnapshot(value: unknown): value is WholeSnapshotShape {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as WholeSnapshotShape;
  return (
    item.schema === 1 &&
    typeof item.sourceDeviceId === 'string' &&
    !!item.values &&
    typeof item.values === 'object' &&
    !Array.isArray(item.values) &&
    Array.isArray(item.versions) &&
    typeof item.version === 'string'
  );
}

function normalizeReceived(value: SettingsReceiveResult | undefined): SettingsReceiveResult {
  return {
    applied: Array.isArray(value?.applied) ? value.applied : [],
    conflicts: Array.isArray(value?.conflicts) ? value.conflicts : [],
    skipped: Number(value?.skipped) || 0,
    rejected: Number(value?.rejected) || 0,
  };
}

export function recordReceived(keys: ConflictKey[], received: SettingsReceiveResult) {
  for (const item of received.conflicts) keys.push({ local: { key: item?.local?.key } });
  return received.applied.length;
}

export async function exchangeWholeSettings(
  call: Call,
  post: Post,
  peer: string,
  identity: Identity,
  signal: AbortSignal,
  keys: ConflictKey[],
) {
  const { deviceId, deviceName } = identity;
  const own = await call<unknown>('syncSettingsExport', { deviceId, complete: true });
  if (!isWholeSnapshot(own)) return null;
  const reply = await post('/sync/settings', { whole: own, peer: deviceName });
  signal.throwIfAborted();
  let pulled = 0;
  if (isWholeSnapshot(reply?.whole)) {
    pulled = recordReceived(
      keys,
      normalizeReceived(
        await call<SettingsReceiveResult>('syncSettingsReceive', {
          whole: reply.whole,
          peer,
          deviceId,
        }),
      ),
    );
  } else if (Array.isArray(reply?.snapshots)) {
    pulled = recordReceived(
      keys,
      normalizeReceived(
        await call<SettingsReceiveResult>('syncSettingsReceive', {
          snapshots: reply.snapshots,
          peer,
          deviceId,
        }),
      ),
    );
  }
  const pushed = Array.isArray(reply?.received?.applied) ? reply.received.applied.length : 0;
  return { pulled, pushed };
}
