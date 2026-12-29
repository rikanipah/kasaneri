/** 同步 HTTP 服务器响应压缩与流式操作能力协商辅助模块。 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import type { SyncOpRequest } from '../../core/action-contracts';
import { syncTraffic } from './traffic';

export const completedBytes = new WeakMap<ServerResponse, { size: number; peerId?: string }>();

export function syncJson(req: IncomingMessage, res: ServerResponse, payload: unknown) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const gzip = body.length >= 1024 && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  const sent = gzip ? gzipSync(body) : body;
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(sent.length),
    vary: 'accept-encoding',
    ...(gzip ? { 'content-encoding': 'gzip' } : {}),
  });
  const transfer = completedBytes.get(res);
  if (transfer) {
    const length = sent.length;
    res.once('finish', () => syncTraffic.record(transfer.size, length, transfer.peerId));
  }
  res.end(sent);
}

/** 能力探测失败时按旧索引协议应答，保证与未升级的对端和测试替身都能互通。 */
export async function opStreamCapability(call: SyncOpRequest, peerDeviceId: string, peerOpIndex: string) {
  try {
    const indexId = await call('syncOpIndex', { readOnly: true });
    if (typeof indexId !== 'string' || !indexId) return null;
    return {
      opStream: 1,
      opIndex: indexId,
      opSeq: Number(await call('syncOpsStreamMax')) || 0,
      opCursor:
        peerDeviceId && peerOpIndex
          ? Number(await call('syncOpCursor', { deviceId: peerDeviceId, indexId: peerOpIndex })) || 0
          : 0,
    };
  } catch {
    return null;
  }
}
