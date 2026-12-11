import { eventBucketReply, eventIndexDigestReply, type EventIndexListing } from './event-index';
import type { BuildIdentity } from '../core/build-identity';
/** 验证同步 HTTP 请求，分派内容、操作和设置通道。 */
import { t } from '../core/i18n';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { SYNC_CLOCK_TOLERANCE_MS, SYNC_PROTOCOL_HEADER, type createSyncRequestVerifier } from './request-auth';
import { CONTENT_IDS_PATH, CONTENT_READ_PATH } from './content-transport';
import { CONTENT_BATCH_SIZE, isVersionId } from './content-versions';
import { CONTENT_ASSET_PATH } from './content-assets';
import { isStudyDecision } from './resolve-conflict';

type ServerDependencies = {
  contentSync?: boolean;
  passphrase: () => string;
  verify: ReturnType<typeof createSyncRequestVerifier>;
  waitForDatabase: () => Promise<void>;
  call: (action: string, payload?: unknown) => Promise<any>;
  getVersion: () => string;
  getBuild?: () => BuildIdentity | null;
  deviceId: string;
  promoteLegacyDecisions: () => Promise<void>;
  writeConflicts: (items: any[], peer: string) => Promise<void>;

  requestSync?: () => void;

  peerSeen?: (peer: { remoteIp: string; deviceId?: string; name?: string; port?: number; nudge: boolean }) => void;

  settingsChanged?: () => void;

  stateChanged?: () => void;
  onError: (error: unknown) => void;
};

function syncJson(req: IncomingMessage, res: ServerResponse, payload: unknown) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  const gzip = body.length >= 1024 && /\bgzip\b/i.test(String(req.headers['accept-encoding'] || ''));
  const sent = gzip ? gzipSync(body) : body;
  res.writeHead(200, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(sent.length),
    vary: 'accept-encoding',
    ...(gzip ? { 'content-encoding': 'gzip' } : {}),
  });
  res.end(sent);
}

/** 能力探测失败时按旧索引协议应答，保证与未升级的对端和测试替身都能互通。 */
async function opStreamCapability(
  call: (action: string, payload?: unknown) => Promise<any>,
  peerDeviceId: string,
  peerOpIndex: string,
) {
  try {
    const indexId = await call('syncOpIndex');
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

export function createSyncHttpServer({
  contentSync,
  passphrase,
  verify,
  waitForDatabase,
  call,
  getVersion,
  getBuild,
  deviceId,
  promoteLegacyDecisions,
  writeConflicts,
  requestSync,
  peerSeen,
  settingsChanged,
  stateChanged,
  onError,
}: ServerDependencies) {
  const server = createServer(async (req, res) => {
    res.setHeader(SYNC_PROTOCOL_HEADER, '2');
    try {
      const settingsPath = req.url === '/sync/settings';
      const contentPath =
        req.url === '/sync/content/ack' ||
        req.url === CONTENT_IDS_PATH ||
        req.url === CONTENT_READ_PATH ||
        req.url === CONTENT_ASSET_PATH;
      const secret = passphrase();
      const allowContent = Boolean(contentSync && secret && req.headers[SYNC_PROTOCOL_HEADER] === '2');
      if (contentPath && !allowContent) {
        res.writeHead(contentSync && secret ? 401 : 404).end();
        return;
      }
      if ((contentPath || settingsPath) && req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if ((contentPath || settingsPath) && size > 32768) {
          res.writeHead(413, { connection: 'close' }).end();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      const denied = verify(req.headers, secret, req.method || '', req.url || '', body);
      if (denied) {
        res.writeHead(denied);
        res.end();
        return;
      }
      let payload;
      try {
        payload = body ? JSON.parse(body) : {};
      } catch {
        res.writeHead(400).end();
        return;
      }
      await waitForDatabase();
      if (contentPath) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          res.writeHead(400).end();
          return;
        }
        if (req.url === '/sync/content/ack') {
          const { deviceId, indexId, seq } = payload;
          if (typeof deviceId !== 'string' || typeof indexId !== 'string' || !Number.isSafeInteger(seq)) {
            res.writeHead(400).end();
            return;
          }
          syncJson(req, res, { ok: await call('syncContentAcknowledge', { deviceId, indexId, seq }) });
          stateChanged?.();
        } else if (req.url === CONTENT_IDS_PATH) {
          const since = payload.since;
          if (since !== undefined) {
            if (!Number.isSafeInteger(since) || since < 0) {
              res.writeHead(400).end();
              return;
            }
            syncJson(req, res, await call('syncContentList', { since }));
          } else {
            const after = payload.after ?? null;
            if (after !== null && !isVersionId(after)) {
              res.writeHead(400).end();
              return;
            }
            syncJson(req, res, await call('syncContentList', { after }));
          }
          stateChanged?.();
        } else if (req.url === CONTENT_ASSET_PATH) {
          const { id, offset } = payload;
          if (!isVersionId(id) || !Number.isSafeInteger(offset) || offset < 0) {
            res.writeHead(400).end();
            return;
          }
          syncJson(req, res, { chunk: await call('syncContentAssetRead', { id, offset }) });
        } else {
          const ids = payload.ids;
          if (!Array.isArray(ids) || ids.length > CONTENT_BATCH_SIZE || !ids.every(isVersionId)) {
            res.writeHead(400).end();
            return;
          }
          syncJson(req, res, { versions: await call('syncContentRead', { ids }) });
        }
        return;
      }

      if (req.url === '/sync/health') {
        syncJson(req, res, { app: 'leafloop', now: Date.now() });
      } else if (req.url === '/sync/ping') {
        const remoteIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/i, '');
        const peerDeviceId =
          typeof payload?.deviceId === 'string' && payload.deviceId.trim() ? payload.deviceId.trim() : undefined;
        const peerName = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined;
        const peerPort = Number.isSafeInteger(payload?.port) && payload.port > 0 ? Number(payload.port) : undefined;
        const peerOpIndex = typeof payload?.opIndex === 'string' ? payload.opIndex.trim() : '';
        peerSeen?.({ remoteIp, deviceId: peerDeviceId, name: peerName, port: peerPort, nudge: false });
        const capability = await opStreamCapability(call, peerDeviceId ?? '', peerOpIndex);
        syncJson(req, res, {
          app: 'leafloop',
          version: getVersion(),
          build: getBuild?.() ?? undefined,
          deviceId: deviceId,
          now: Date.now(),
          studyChanges: 1,
          settingsSync: 1,
          nudge: 1,
          eventBuckets: 1,
          eventReceipts: 1,
          discardReceipts: 1,
          ...(capability ?? {}),
          ...(allowContent
            ? { contentVersions: 1, contentAssets: 1, contentAnchorRanges: 1, contentSeq: 1, contentAck: 1 }
            : {}),
        });
      } else if (req.url === '/sync/notify') {
        const remoteIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/i, '');
        const peerDeviceId =
          typeof payload?.deviceId === 'string' && payload.deviceId.trim() ? payload.deviceId.trim() : undefined;
        const peerName = typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : undefined;
        const peerPort = Number.isSafeInteger(payload?.port) && payload.port > 0 ? Number(payload.port) : undefined;
        peerSeen?.({ remoteIp, deviceId: peerDeviceId, name: peerName, port: peerPort, nudge: true });
        requestSync?.();
        syncJson(req, res, { ok: true });
      } else if (req.url === '/sync/settings') {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.snapshots)) {
          res.writeHead(400).end();
          return;
        }
        const peerLabel =
          typeof payload.peer === 'string' && payload.peer.trim()
            ? payload.peer.trim().slice(0, 80)
            : req.socket.remoteAddress || t('未知对端');
        const received = await call('syncSettingsReceive', { snapshots: payload.snapshots, peer: peerLabel, deviceId });
        const snapshots = await call('syncSettingsExport', { deviceId });
        if (received?.applied?.length || received?.conflicts?.length) settingsChanged?.();
        syncJson(req, res, { snapshots, received });
      } else if (req.url === '/sync/ids') {
        const request = {
          studyChanges: payload.studyChanges,
          eventReceipts: payload.eventReceipts === 1 ? 1 : undefined,
          discardReceipts: payload.discardReceipts === 1 ? 1 : undefined,
        };
        if (typeof payload.knownDigest === 'string') {
          const digest = await call('syncIdsAll', { ...request, digestOnly: true });
          const reply = eventIndexDigestReply(digest, payload.knownDigest, payload.requestBuckets === 1);
          if (reply) {
            syncJson(req, res, reply);
            return;
          }
        }
        const listing: EventIndexListing = request.eventReceipts
          ? await call('syncIdsAll', request)
          : { ids: await call('syncIdsAll', request) };
        syncJson(
          req,
          res,
          eventBucketReply(listing.ids, payload.knownBuckets, listing.retiredIds) ?? { ...listing, scheduleChoices: 2 },
        );
      } else if (req.url === '/sync/decisions') {
        await promoteLegacyDecisions();
        if (payload.decisions === undefined) {
          const decisions = await call('syncDecisions');
          syncJson(req, res, {
            decisions: decisions.filter(
              (item: any) =>
                (payload.choiceRounds === 1 || !item.round) && (payload.studyChanges === 1 || !isStudyDecision(item)),
            ),
          });
        } else syncJson(req, res, await call('syncApplyDecisions', { decisions: payload.decisions }));
      } else if (req.url === '/sync/ops/stream') {
        const { sinceSeq, indexId, limit, studyChanges } = payload;
        if (
          !Number.isSafeInteger(sinceSeq) ||
          sinceSeq < 0 ||
          typeof indexId !== 'string' ||
          (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || limit > 5000))
        ) {
          res.writeHead(400).end();
          return;
        }
        syncJson(
          req,
          res,
          await call('syncOpsStream', {
            sinceSeq,
            indexId,
            limit: limit ?? 2000,
            studyChanges: studyChanges === 1 ? 1 : undefined,
          }),
        );
      } else if (req.url === '/sync/fetch') syncJson(req, res, { ops: await call('syncOps', { ids: payload.ids }) });
      else if (req.url === '/sync/push') {
        const ops = Array.isArray(payload.ops) ? payload.ops : [];
        const limit = Date.now() + SYNC_CLOCK_TOLERANCE_MS;
        const future = ops.find((op: any) => Number(op?.reviewedAt) > limit);
        if (future) {
          syncJson(req, res, {
            ok: false,
            error: 'clock-skew',
            detail: t(
              '对端时钟比本机快，请先校准系统时间（Windows：设置→时间和语言→立即同步；Linux：chrony/systemd-timesyncd）。',
            ),
          });
          return;
        }
        const result = await call('syncApplyOps', { ops });
        if (result.conflicts?.length) await writeConflicts(result.conflicts, req.socket.remoteAddress || t('未知对端'));
        const sender = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
        const senderIndex = typeof payload.opIndex === 'string' ? payload.opIndex.trim() : '';
        const senderSeq = Number(payload.opSeq);
        if (sender && senderIndex && Number.isSafeInteger(senderSeq) && senderSeq > 0)
          await call('syncOpCursor', {
            deviceId: sender,
            indexId: senderIndex,
            seq: senderSeq,
          });
        syncJson(req, res, result);
        stateChanged?.();
      } else {
        res.writeHead(404);
        res.end();
      }
    } catch (error) {
      onError(error);
      res.writeHead(500);
      res.end(String(error));
    }
  });
  server.on('error', onError);
  return server;
}
