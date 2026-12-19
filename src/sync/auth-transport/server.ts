import { mobileCacheCheck } from './mobile-attachment';
import type { SyncOpRequest } from '../../core/action-contracts';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { syncTraffic } from './traffic';
import { gzipSync } from 'node:zlib';
import type { BuildIdentity } from '../../core/build-identity';
/** 验证同步 HTTP 请求，分派内容、操作和设置通道。 */
import { t } from '../../core/i18n';
import { ASCENDING_TODO_PRIORITY_SCALE, isTodoPriorityScale } from '../../core/priority-queue';
import { serveRestore, restorePath } from './restore-transfer';
import type { RestoreChannel, LibraryShare, ShareRoute } from '../../core/model';
import { isStudyDecision } from '../conflicts';
import { CONTENT_ASSET_PATH, CONTENT_BATCH_SIZE, isVersionId } from '../content-sync';
import { type EventIndexListing, eventBucketReply, eventIndexDigestReply, type SyncConflict } from '../op-reducers';
import { POINTS_PATH, POINTS_PUSH_PATH, pointRequest } from './point-transport';
import {
  contentListRequest,
  receiveContentChange,
  contentCapabilities,
  CONTENT_IDS_PATH,
  isContentChange,
  contentRequestLimit,
  isContentPath,
} from './content-transport';
import { RESTORE_BLOCKED, SYNC_PRIORITY_BLOCKED } from './error-message';
import {
  type createSyncRequestVerifier,
  deviceProof,
  SYNC_CLOCK_TOLERANCE_MS,
  SYNC_PROTOCOL_HEADER,
} from './request-auth';
import { libraryDeclaration, readPeer, type SyncRequest } from './sync-request';

export type ServerDependencies = {
  readRestore?: RestoreChannel['read'];
  sharing?: {
    allow: (route?: ShareRoute) => boolean;
    receive: (message: ShareRoute & Pick<LibraryShare, 'name' | 'status'>) => unknown;
  };
  contentSync?: boolean;
  requirePriorityScale?: boolean;
  passphrase: () => string;
  verify: ReturnType<typeof createSyncRequestVerifier>;
  waitForDatabase: () => Promise<void>;
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
  getVersion: () => string;
  getBuild?: () => BuildIdentity | null;
  deviceId: string;
  promoteLegacyDecisions: () => Promise<void>;
  writeConflicts: (items: SyncConflict[], peer: string) => Promise<void>;
  requestSync?: () => void;
  peerSeen?: (peer: { remoteIp: string; deviceId?: string; name?: string; port?: number; nudge: boolean }) => void;
  settingsChanged?: () => void;
  stateChanged?: () => void;
  restoreChecked?: (route: ShareRoute, matched: boolean) => void;
  onError: (error: unknown) => void;
};

const completedBytes = new WeakMap<ServerResponse, { size: number; peerId?: string }>();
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
  const transfer = completedBytes.get(res);
  if (transfer) {
    const length = sent.length;
    res.once('finish', () => syncTraffic.record(transfer.size, length, transfer.peerId));
  }
  res.end(sent);
}

/** 能力探测失败时按旧索引协议应答，保证与未升级的对端和测试替身都能互通。 */
async function opStreamCapability(call: SyncOpRequest, peerDeviceId: string, peerOpIndex: string) {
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

/** 路由提示只用于选择签名上下文，验签成功后才允许取得对应库的数据库租约。 */
export type SyncTarget = {
  secret: string;
  open: () => Promise<{ deps: ServerDependencies; release?: () => void } | undefined>;
};

type RoutedServer = Pick<
  ServerDependencies,
  'contentSync' | 'requirePriorityScale' | 'getVersion' | 'verify' | 'onError'
> & {
  select: (route?: ShareRoute) => SyncTarget | undefined;
};

export function createSyncHttpServer(initial: ServerDependencies | RoutedServer) {
  const select = 'select' in initial ? initial.select : undefined;
  const server = createServer(async (req, res) => {
    res.setHeader(SYNC_PROTOCOL_HEADER, '2');
    let release: (() => void) | undefined;
    let onError = initial.onError;
    try {
      const controlPath = req.url === '/sync/share';
      const settingsPath = req.url === '/sync/settings' || req.url === '/sync/clear-history';
      const dataPath = !controlPath && req.url !== '/sync/health' && req.url !== '/sync/notify';
      const contentPath = isContentPath(req.url);
      // 普通请求必须固定在接收时的前台代次，慢请求不能随切库漂移。
      const foreground = select?.();
      if ((controlPath || contentPath || settingsPath) && req.method !== 'POST') {
        res.writeHead(405).end();
        return;
      }
      // 阅读点和附件分片按各自的上限接收，其他控制请求保持原限额。
      const requestLimit = contentRequestLimit(req.url);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if ((controlPath || contentPath || settingsPath || req.url === restorePath) && size > requestLimit) {
          res.writeHead(413, { connection: 'close' }).end();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      const body = Buffer.concat(chunks).toString('utf8');
      let payload: SyncRequest;
      try {
        payload = body ? JSON.parse(body) : {};
      } catch {
        res.writeHead(400).end();
        return;
      }
      const envelope = payload as { share?: ShareRoute; data?: SyncRequest };
      const route = !controlPath ? envelope?.share : undefined;
      const target = route ? select?.(route) : foreground;
      if (select && !target) {
        res.writeHead(403).end();
        return;
      }
      const secret = target?.secret ?? ('passphrase' in initial ? initial.passphrase() : '');
      const allowContent = Boolean(initial.contentSync && secret && req.headers[SYNC_PROTOCOL_HEADER] === '2');
      if (contentPath && !allowContent) {
        res.writeHead(initial.contentSync && secret ? 401 : 404).end();
        return;
      }
      const denied = initial.verify(req.headers, secret, req.method || '', req.url || '', body);
      if (denied) {
        res.writeHead(denied).end();
        return;
      }
      const declared = route ? envelope?.data : payload;
      // 独立旧协议传输层只接收无刻度请求。桌面资料库强制声明并逐库核实。
      const validDeclaration = initial.requirePriorityScale
        ? !!secret &&
          req.headers[SYNC_PROTOCOL_HEADER] === '2' &&
          typeof declared?.version === 'string' &&
          !!declared.version &&
          declared.version === initial.getVersion() &&
          isTodoPriorityScale(declared.priorityScale)
        : declared?.priorityScale === undefined;
      if (dataPath && !validDeclaration) {
        // 声明属于已验签的本请求和资料库；缺失时不打开后台库。
        res.writeHead(SYNC_PRIORITY_BLOCKED).end();
        return;
      }
      const lease = target
        ? await target.open()
        : 'passphrase' in initial
          ? { deps: initial, release: undefined }
          : undefined;
      if (!lease) {
        res.writeHead(503).end();
        return;
      }
      release = lease.release;
      const {
        waitForDatabase,
        sharing,
        call: execute,
        getVersion,
        getBuild,
        deviceId,
        promoteLegacyDecisions,
        writeConflicts,
        requestSync,
        peerSeen,
        settingsChanged,
        stateChanged,
      } = lease.deps;
      onError = lease.deps.onError;
      if (req.url === '/sync/health' && payload?.challenge !== undefined) {
        const challenge = payload.challenge;
        if (
          !secret ||
          req.headers[SYNC_PROTOCOL_HEADER] !== '2' ||
          typeof challenge !== 'string' ||
          !/^[a-f0-9-]{36}$/.test(challenge)
        ) {
          res.writeHead(400).end();
          return;
        }
        syncJson(req, res, { deviceId, proof: deviceProof(secret, challenge, deviceId) });
        return;
      }
      if (controlPath) {
        if (!sharing || !secret || req.headers[SYNC_PROTOCOL_HEADER] !== '2') {
          res.writeHead(403).end();
          return;
        }
        try {
          syncJson(req, res, sharing.receive(payload as ShareRoute & Pick<LibraryShare, 'name' | 'status'>));
        } catch {
          res.writeHead(403).end();
        }
        return;
      }
      const permitted = () =>
        (!route && req.url === '/sync/health') ||
        (route
          ? !!secret && req.headers[SYNC_PROTOCOL_HEADER] === '2' && !!sharing?.allow(route)
          : !sharing || sharing.allow());
      if (!permitted()) {
        res.writeHead(403).end();
        return;
      }
      if (route) {
        if (!envelope.data || typeof envelope.data !== 'object') {
          res.writeHead(400).end();
          return;
        }
        payload = envelope.data;
      }
      if (req.url !== '/sync/health') completedBytes.set(res, { size, peerId: route?.deviceId });
      const call = async <T = unknown>(action: string, input?: unknown) => {
        if (!permitted()) throw Error(t('共享状态已改变，请刷新。'));
        const result = await execute<T>(action, input);
        if (!permitted()) throw Error(t('共享状态已改变，请刷新。'));
        return result;
      };
      const opsCall: SyncOpRequest = call;
      await waitForDatabase();
      if (!permitted()) {
        res.writeHead(403).end();
        return;
      }
      if (dataPath && initial.requirePriorityScale) {
        const local = await libraryDeclaration(call);
        if (local.priorityScale !== declared?.priorityScale) return void res.writeHead(SYNC_PRIORITY_BLOCKED).end();
        if (req.url === restorePath) {
          if (!route || req.method !== 'POST' || !lease.deps.readRestore) return void res.writeHead(403).end();
          const reply = await serveRestore(lease.deps.readRestore, route, secret, local.restoreGeneration, payload);
          if (!permitted()) return void res.writeHead(403).end();
          return syncJson(req, res, reply);
        }
        const matched = local.restoreGeneration === declared?.restoreGeneration;
        if (route && req.url === '/sync/ping' && route.deviceId === payload.deviceId)
          lease.deps.restoreChecked?.(route, matched);
        if (!matched) return void res.writeHead(RESTORE_BLOCKED).end();
      }
      if (contentPath) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          res.writeHead(400).end();
          return;
        }
        if (isContentChange(req.url)) {
          const reply = await receiveContentChange(req.url, payload, call);
          if (!reply) {
            res.writeHead(400).end();
            return;
          }
          syncJson(req, res, reply);
          stateChanged?.();
        } else if (req.url === '/sync/content/ack') {
          const { deviceId, indexId, seq } = payload;
          if (typeof deviceId !== 'string' || typeof indexId !== 'string' || !Number.isSafeInteger(seq)) {
            res.writeHead(400).end();
            return;
          }
          syncJson(req, res, { ok: await call('syncContentAcknowledge', { deviceId, indexId, seq }) });
          stateChanged?.();
        } else if (req.url === POINTS_PATH || req.url === POINTS_PUSH_PATH) {
          const request = pointRequest(req.url, payload);
          if (!request) {
            res.writeHead(400).end();
            return;
          }
          syncJson(req, res, await call(request.action, request.input));
          if (req.url === POINTS_PUSH_PATH) stateChanged?.();
        } else if (req.url === CONTENT_IDS_PATH) {
          const request = contentListRequest(payload);
          if (!request) {
            res.writeHead(400).end();
            return;
          }
          syncJson(req, res, await call('syncContentList', request));
          stateChanged?.();
        } else if (req.url === CONTENT_ASSET_PATH) {
          const { id, offset } = payload;
          const result =
            payload.ids !== undefined
              ? await mobileCacheCheck(payload, secret, call)
              : isVersionId(id) && typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0
                ? { chunk: await call('syncContentAssetRead', { id, offset }) }
                : null;
          if (!result) res.writeHead(400).end();
          else syncJson(req, res, result);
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
        const peer = readPeer(req, payload);
        const peerOpIndex = typeof payload?.opIndex === 'string' ? payload.opIndex.trim() : '';
        peerSeen?.({ ...peer, nudge: false });
        const capability = await opStreamCapability(call, peer.deviceId ?? '', peerOpIndex);
        syncJson(req, res, {
          app: 'leafloop',
          version: getVersion(),
          priorityScale: declared?.priorityScale,
          restoreGeneration: declared?.restoreGeneration,
          build: getBuild?.() ?? undefined,
          deviceId: deviceId,
          now: Date.now(),
          clearHistory: declared?.priorityScale === ASCENDING_TODO_PRIORITY_SCALE ? 1 : undefined,
          studyChanges: 1,
          settingsSync: 1,
          deckSettings: declared?.priorityScale === ASCENDING_TODO_PRIORITY_SCALE ? 1 : undefined,
          nudge: 1,
          eventBuckets: 1,
          eventReceipts: 1,
          discardReceipts: 1,
          ...(capability ?? {}),
          ...contentCapabilities(allowContent, declared?.priorityScale),
        });
      } else if (req.url === '/sync/notify') {
        const peer = readPeer(req, payload);
        peerSeen?.({ ...peer, nudge: true });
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
        const deckSettings = payload.deckSettings === 1 ? 1 : undefined;
        if (deckSettings && declared?.priorityScale !== ASCENDING_TODO_PRIORITY_SCALE) {
          res.writeHead(SYNC_PRIORITY_BLOCKED).end();
          return;
        }
        const received = await call<{ applied?: unknown[]; conflicts?: unknown[] }>('syncSettingsReceive', {
          deckSettings,
          snapshots: payload.snapshots,
          peer: peerLabel,
          deviceId,
        });
        const snapshots =
          deckSettings && payload.pushOnly ? [] : await call('syncSettingsExport', { deviceId, deckSettings });
        if (received?.applied?.length || received?.conflicts?.length) settingsChanged?.();
        syncJson(req, res, { snapshots, received });
      } else if (req.url === '/sync/ids') {
        const request = {
          studyChanges: payload.studyChanges,
          eventReceipts: payload.eventReceipts === 1 ? 1 : undefined,
          discardReceipts: payload.discardReceipts === 1 ? 1 : undefined,
        };
        if (typeof payload.knownDigest === 'string') {
          const digest = await call<string>('syncIdsAll', { ...request, digestOnly: true });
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
      } else if (req.url === '/sync/clear-history') {
        if (!initial.requirePriorityScale || declared?.priorityScale !== ASCENDING_TODO_PRIORITY_SCALE) {
          res.writeHead(403).end();
          return;
        }
        const result = await call<{ applied: number }>('syncHistoryExchange', payload.exchange);
        syncJson(req, res, result);
        if (result.applied || (payload.exchange as { items?: unknown })?.items) stateChanged?.();
      } else if (req.url === '/sync/decisions') {
        await promoteLegacyDecisions();
        if (payload.decisions === undefined) {
          const decisions = (await call('syncDecisions')) as Array<{
            round?: unknown;
            action?: unknown;
            kind?: unknown;
            nodeId?: unknown;
          }>;
          syncJson(req, res, {
            decisions: decisions.filter(
              item =>
                (payload.choiceRounds === 1 || !item.round) &&
                (payload.studyChanges === 1 || !isStudyDecision(item as Parameters<typeof isStudyDecision>[0])),
            ),
          });
        } else syncJson(req, res, await call('syncApplyDecisions', { decisions: payload.decisions }));
      } else if (req.url === '/sync/ops/stream') {
        const { sinceSeq, indexId, limit, studyChanges } = payload;
        if (
          typeof sinceSeq !== 'number' ||
          !Number.isSafeInteger(sinceSeq) ||
          sinceSeq < 0 ||
          typeof indexId !== 'string' ||
          (limit !== undefined &&
            (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 5000))
        ) {
          res.writeHead(400).end();
          return;
        }
        syncJson(
          req,
          res,
          await opsCall('syncOpsStream', {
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
        const future = ops.find((op: unknown) => Number((op as { reviewedAt?: unknown } | null)?.reviewedAt) > limit);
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
        const result = await call<{ conflicts?: SyncConflict[] }>('syncApplyOps', { ops });
        if (result.conflicts?.length) await writeConflicts(result.conflicts, req.socket.remoteAddress || t('未知对端'));
        const sender = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
        const senderIndex = typeof payload.opIndex === 'string' ? payload.opIndex.trim() : '';
        const senderSeq = Number(payload.opSeq);
        if (sender && senderIndex && Number.isSafeInteger(senderSeq) && senderSeq > 0)
          await opsCall('syncOpCursor', {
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
    } finally {
      release?.();
    }
  });
  server.on('error', initial.onError);
  return server;
}
