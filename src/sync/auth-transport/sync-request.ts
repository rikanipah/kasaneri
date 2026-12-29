/** 按当前资料库读取请求所需的恢复记录和优先度刻度。 */
import type { IncomingMessage } from 'node:http';
import { restoreNotice } from './error-message';
export async function libraryDeclaration(call: (action: string, input: unknown) => Promise<unknown>) {
  const raw = await call('syncPriorityScale', { includeRestore: true });
  if (raw && typeof raw === 'object' && 'scale' in raw && 'generation' in raw) {
    if (typeof raw.generation !== 'string' || !/^[a-f0-9]{64}$/.test(raw.generation)) throw Error(restoreNotice());
    return { priorityScale: raw.scale, restoreGeneration: raw.generation };
  }
  return { priorityScale: raw, restoreGeneration: undefined };
}

export function readPeer(req: IncomingMessage, payload: SyncRequest) {
  const remoteIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/i, '');
  const peerDeviceId =
    typeof payload?.deviceId === 'string' && payload.deviceId.trim() ? payload.deviceId.trim() : undefined;
  const peerName = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined;
  const peerPort =
    typeof payload?.port === 'number' && Number.isSafeInteger(payload.port) && payload.port > 0
      ? Number(payload.port)
      : undefined;
  return { remoteIp, deviceId: peerDeviceId, name: peerName, port: peerPort };
}

/** 同步请求在校验前的可选字段。 */
export type SyncRequest = Partial<
  Record<
    | 'parent'
    | 'node'
    | 'title'
    | 'content'
    | 'answer'
    | 'imageLayout'
    | 'exchange'
    | 'deletion'
    | 'restore'
    | 'historyDigest'
    | 'checkEditMirror'
    | 'includeReason'
    | 'includeOrigin'
    | 'challenge'
    | 'deviceId'
    | 'name'
    | 'port'
    | 'peer'
    | 'version'
    | 'priorityScale'
    | 'restoreGeneration'
    | 'indexId'
    | 'seq'
    | 'since'
    | 'after'
    | 'deletedAt'
    | 'id'
    | 'offset'
    | 'ids'
    | 'items'
    | 'opIndex'
    | 'sinceSeq'
    | 'limit'
    | 'ops'
    | 'opSeq'
    | 'snapshots'
    | 'deckSettings'
    | 'pushOnly'
    | 'studyChanges'
    | 'eventReceipts'
    | 'discardReceipts'
    | 'knownDigest'
    | 'requestBuckets'
    | 'knownBuckets'
    | 'decisions'
    | 'choiceRounds',
    unknown
  >
>;

/** 旧协议没有流头。损坏的事件列表不能被当作已扫描的过滤空页。 */
export function readEventPush(payload: SyncRequest) {
  const ops = payload.ops;
  if (!Array.isArray(ops) || ops.some(op => !op || typeof op !== 'object' || Array.isArray(op))) return null;
  const sender = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
  if (payload.opSeq === undefined && payload.opIndex === undefined) return { ops, sender };
  const indexId = typeof payload.opIndex === 'string' ? payload.opIndex.trim() : '';
  const seq = payload.opSeq;
  if (!sender || !indexId || typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 1) return null;
  return { ops, sender, cursor: { deviceId: sender, indexId, seq } };
}
