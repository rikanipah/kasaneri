/** 单对端同步协议：握手、内容版本拉取、事件索引差分、排程决策与设置同步。 */
import { parseBuildIdentity } from '../../core/build-identity';
import { t } from '../../core/i18n';
import type { SettingsReceiveResult, SettingsSnapshot } from '../../settings/sync';
import type { SyncFailureKind } from '../auth-transport';
import {
  fetchCauseDetail,
  pullContentVersions,
  syncErrorMessage,
  syncPeerPost,
  SYNC_CLOCK_TOLERANCE_MS,
} from '../auth-transport';
import { isStudyDecision, type SyncDecision } from '../conflicts';
import {
  eventBucketDifference,
  eventBucketDigests,
  eventIndexDifference,
  type EventIndexListing,
  type SyncConflict,
  type SyncOp,
} from '../op-reducers';
import type { ContentWait, SyncLogEntry, SyncStatus } from './state-store';

export function isTransientSyncError(error: unknown): boolean {
  const code = (error as { cause?: { code?: string } } | undefined)?.cause?.code ?? '';
  return (
    code === 'ECONNRESET' ||
    code === 'EPIPE' ||
    code === 'UND_ERR_SOCKET' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'EAI_AGAIN' ||
    (error as Error | undefined)?.name === 'TimeoutError'
  );
}

type PeerIndexReply = {
  unchanged?: boolean;
  digest?: string;
  ids?: string[];
  retiredIds?: string[];
  changedBuckets?: unknown;
  scheduleChoices?: number;
  bucketRetry?: boolean;
};

export interface PeerSyncContext {
  contentSync?: boolean;
  identity: {
    deviceId: string;
    deviceName: string;
    passphrase: string;
    port: number;
    getVersion: () => string;
  };
  status: SyncStatus;
  state: {
    call: <T = unknown>(action: string, payload?: unknown) => Promise<T>;
    nudgeAddresses: Set<string>;
    reportedPeerVersions: Map<string, string>;
    contentWaitByDevice: Map<string, ContentWait>;
  };
  log: {
    writeLog: (scope: string, detail: unknown) => void;
    pushSyncLog: (entry: SyncLogEntry) => void;
    getLastLogSignature: () => string;
    setLastLogSignature: (sig: string) => void;
    recordFailure: (kind: SyncFailureKind, peer: string, address: string, message: string) => void;
  };
  sync: {
    writeConflicts: (conflicts: SyncConflict[], peer: string) => Promise<void>;
    promoteLegacyDecisions: () => Promise<void>;
    saveLastOk: (at: number) => void;
    refreshPendingCounts: () => Promise<void>;
  };
}

/** 游标增量收发：日常同步只搬运本次新增的事件，与历史总量无关。 */
async function streamSync(
  ctx: PeerSyncContext,
  post: (path: string, body: unknown) => Promise<any>,
  base: string,
  signal: AbortSignal,
  options: {
    peerDevice: string;
    peerIndex: string;
    peerSeq: number;
    peerCursor: number;
    ownIndex: string;
    ownMaxSeq: number;
    studyChanges: boolean;
  },
): Promise<{ pulled: number; pushed: number }> {
  let pulled = 0,
    pushed = 0;
  const page = { limit: 2000, ...(options.studyChanges ? { studyChanges: 1 } : {}) };

  let cursor = await ctx.state.call<number>('syncOpCursor', {
    deviceId: options.peerDevice,
    indexId: options.peerIndex,
  });
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > options.peerSeq) cursor = 0;
  for (;;) {
    const reply = await post('/sync/ops/stream', { ...page, sinceSeq: cursor, indexId: options.peerIndex });
    signal.throwIfAborted();
    const ops = Array.isArray(reply?.ops) ? reply.ops : [];
    if (ops.length) {
      const result = await ctx.state.call<{ applied: number; conflicts?: SyncConflict[] }>('syncApplyOps', { ops });
      ctx.status.pulled += result.applied;
      pulled += result.applied;
      if (Array.isArray(result.conflicts) && result.conflicts.length)
        await ctx.sync.writeConflicts(result.conflicts, base);
    }
    const next = Number(reply?.nextSeq ?? cursor);
    if (!Number.isSafeInteger(next) || next < cursor) throw Error(t('同步游标异常。'));
    if (next === cursor) break;
    cursor = next;
    await ctx.state.call('syncOpCursor', { deviceId: options.peerDevice, indexId: options.peerIndex, seq: cursor });
    if (reply?.more !== true) break;
  }

  let send = options.peerCursor;
  if (!Number.isSafeInteger(send) || send < 0 || send > options.ownMaxSeq) send = 0;
  for (;;) {
    const window = await ctx.state.call<{ ops: unknown[]; nextSeq: number; more: boolean }>('syncOpsStream', {
      ...page,
      sinceSeq: send,
      indexId: options.ownIndex,
    });
    const ops = Array.isArray(window?.ops) ? window.ops : [];
    const next = Number(window?.nextSeq ?? send);
    if (!Number.isSafeInteger(next) || next < send) break;
    if (ops.length || next > send) {
      const answer = await post('/sync/push', {
        ops,
        deviceId: ctx.identity.deviceId,
        opIndex: options.ownIndex,
        opSeq: next,
      });
      if (answer && answer.ok === false && answer.error === 'clock-skew')
        throw Error(String(answer.detail || t('对端时钟与推送数据不一致。')));
      ctx.status.pushed += ops.length;
      pushed += ops.length;
    }
    if (next <= send) break;
    send = next;
    if (window?.more !== true) break;
  }
  return { pulled, pushed };
}

export async function runSyncWithPeer(
  ctx: PeerSyncContext,
  base: string,
  signal: AbortSignal,
  onConnect: () => void,
): Promise<{ deviceId: string }> {
  const startedAt = Date.now();
  let pulled = 0,
    pushed = 0;
  let contentSummary = '',
    settingsSummary = '',
    contentError: Error | undefined;
  const send = syncPeerPost(base, ctx.identity.passphrase);
  const post = (path: string, body: unknown, deadline = AbortSignal.timeout(path === '/sync/ping' ? 10000 : 45000)) =>
    send(path, body, AbortSignal.any([signal, deadline]));

  const opIndex = await ctx.state.call<string>('syncOpIndex');
  const ping = await post('/sync/ping', {
    deviceId: ctx.identity.deviceId,
    name: ctx.identity.deviceName,
    port: ctx.identity.port,
    opIndex,
  });
  signal.throwIfAborted();
  onConnect();
  const peerVersion = String(ping.version || '');
  const peerBuild = parseBuildIdentity(ping.build);
  if (peerBuild) ctx.status.peerBuilds[base] = peerBuild;
  else delete ctx.status.peerBuilds[base];
  if (peerVersion) {
    ctx.status.version = ctx.identity.getVersion();
    ctx.status.peerVersions = { ...ctx.status.peerVersions, [base]: peerVersion };
  }
  if (ping.nudge === 1) ctx.state.nudgeAddresses.add(base);
  else ctx.state.nudgeAddresses.delete(base);
  if (
    peerVersion &&
    peerVersion !== ctx.identity.getVersion() &&
    ctx.state.reportedPeerVersions.get(base) !== peerVersion
  ) {
    ctx.state.reportedPeerVersions.set(base, peerVersion);
    ctx.log.writeLog(
      t('对端版本不一致'),
      JSON.stringify({ peer: base, peerVersion, local: ctx.identity.getVersion() }),
    );
  }
  const peerNow = Number(ping.now);
  if (Number.isFinite(peerNow)) {
    const skew = peerNow - Date.now();
    if (Math.abs(skew) > SYNC_CLOCK_TOLERANCE_MS) {
      const seconds = Math.round(Math.abs(skew) / 1000);
      const direction =
        skew > 0 ? t('本机时钟比 {0} 慢 {1} 秒', base, seconds) : t('本机时钟比 {0} 快 {1} 秒', base, seconds);
      throw Error(
        direction +
          t(
            '，已超过 {0} 分钟的同步容差，本轮同步已暂停：请在两台机器上开启自动校时（Windows：设置 → 时间和语言 → 自动设置时间；Linux：sudo timedatectl set-ntp true）。',
            Math.round(SYNC_CLOCK_TOLERANCE_MS / 60000),
          ),
      );
    }
  }

  if (ctx.contentSync && ctx.identity.passphrase && ping.contentVersions === 1 && ping.contentAnchorRanges !== 1) {
    if (ctx.state.reportedPeerVersions.get(base) !== peerVersion + '!anchorRanges') {
      ctx.state.reportedPeerVersions.set(base, peerVersion + '!anchorRanges');
      ctx.log.writeLog(
        t('对端版本不一致'),
        JSON.stringify({ peer: base, peerVersion, local: ctx.identity.getVersion(), missing: 'contentAnchorRanges' }),
      );
    }
  }
  if (ctx.contentSync && ctx.identity.passphrase && ping.contentVersions === 1 && ping.contentAnchorRanges === 1) {
    try {
      const trace: { stage: string; from?: number; to?: number; indexId?: string } = { stage: 'index' };
      const deviceId = String(ping.deviceId || base);
      const pull = () =>
        pullContentVersions(
          (path, payload) => {
            trace.stage = path;
            return post(path, payload);
          },
          async <T = unknown>(action: string, payload?: unknown): Promise<T> => {
            signal.throwIfAborted();
            trace.stage = action;
            const result = await ctx.state.call<T>(action, payload);
            if (action === 'syncContentPeerSeq') {
              trace.from ??= Number(result);
              trace.to = Number(result);
              trace.indexId = (payload as { indexId: string }).indexId;
            }
            if (action === 'syncContentPeerSeqSave') trace.to = (payload as { seq: number }).seq;
            return result;
          },
          ping.contentAssets === 1,
          ping.contentSeq === 1 ? String(ping.deviceId || '') : undefined,
          ping.contentAck === 1 ? ctx.identity.deviceId : undefined,
        );
      try {
        let content;
        try {
          content = await pull();
        } catch (error) {
          if (!isTransientSyncError(error)) throw error;
          await new Promise(resolve => setTimeout(resolve, 1500));
          signal.throwIfAborted();
          content = await pull();
        }
        ctx.status.pendingItems = content.waiting ?? [];
        ctx.status.contentConflicts = Number(content.conflicts) || 0;
        if (
          content.received ||
          content.applied ||
          content.merged ||
          content.conflicts ||
          content.pending ||
          content.attachments
        ) {
          contentSummary =
            t(
              ' · 内容接收 {0} / 写入 {1} / 附件 {2} / 冲突 {3} / 待处理 {4}',
              content.received,
              content.applied,
              content.attachments,
              content.conflicts,
              content.pending,
            ) + (content.merged ? t(' / 自动合并 {0}', content.merged) : '');
        }
        const blocker = content.waiting[0];
        const progress = content.received + content.applied + content.merged + content.attachments;
        const counts = {
          received: content.received,
          applied: content.applied,
          merged: content.merged,
          attachments: content.attachments,
          pending: content.pending,
          conflicts: content.conflicts,
        };
        const wait = content.pending || content.conflicts;
        const signature = JSON.stringify([
          trace.indexId,
          trace.to,
          content.pending,
          content.conflicts,
          blocker?.nodeId,
          blocker?.reason,
          blocker?.ids,
        ]);
        const previous = ctx.state.contentWaitByDevice.get(deviceId);
        const stalled = Boolean(wait && !progress && previous?.signature === signature);
        if (progress || trace.from !== trace.to || (wait && (!stalled || !previous?.reported))) {
          ctx.log.writeLog(
            t('卡片内容同步'),
            JSON.stringify({
              peer: base,
              deviceId,
              ...trace,
              ...counts,
              stalled,
              reason: blocker?.reason || (content.conflicts ? 'conflict' : undefined),
              nodeId: blocker?.nodeId,
            }),
          );
        }
        if (wait) ctx.state.contentWaitByDevice.set(deviceId, { signature, reported: stalled });
        else ctx.state.contentWaitByDevice.delete(deviceId);
      } catch (error) {
        ctx.log.writeLog(
          t('卡片内容同步失败 {0}', base),
          JSON.stringify({ deviceId, ...trace, reason: fetchCauseDetail(error) || syncErrorMessage(error) }),
        );
        throw error;
      }
    } catch (error) {
      signal.throwIfAborted();
      contentError = Object.assign(Error(t('卡片内容同步失败 · {0}', syncErrorMessage(error)), { cause: error }), {
        syncStage: 'content',
      });
    }
  }
  signal.throwIfAborted();
  const replayed = await ctx.state.call<{ applied: number; conflicts?: SyncConflict[] }>('syncReplayPending');
  ctx.status.pulled += replayed.applied;
  pulled += replayed.applied;
  if (replayed.conflicts?.length) await ctx.sync.writeConflicts(replayed.conflicts, t('先前暂存的对端操作'));
  const studyChanges = ping.studyChanges === 1 ? 1 : undefined;
  const discardReceipts = ping.discardReceipts === 1;
  const indexRequest = {
    studyChanges,
    eventReceipts: ping.eventReceipts === 1 ? 1 : undefined,
    discardReceipts: discardReceipts ? 1 : undefined,
  };
  const streaming = ping.opStream === 1 && typeof ping.opIndex === 'string' && ping.opIndex.length > 0;
  let peerIndex: PeerIndexReply = { scheduleChoices: 2 };
  if (streaming) {
    const outcome = await streamSync(ctx, post, base, signal, {
      peerDevice: String(ping.deviceId ?? base),
      peerIndex: String(ping.opIndex),
      peerSeq: Number(ping.opSeq ?? 0),
      peerCursor: Number(ping.opCursor ?? 0),
      ownIndex: opIndex,
      ownMaxSeq: await ctx.state.call<number>('syncOpsStreamMax'),
      studyChanges: Boolean(studyChanges),
    });
    pulled += outcome.pulled;
    pushed += outcome.pushed;
  } else {
    const digest = await ctx.state.call<string>('syncIdsAll', { ...indexRequest, digestOnly: true });
    const requestBuckets = ping.eventBuckets === 1 ? 1 : undefined;
    peerIndex = await post('/sync/ids', { ...indexRequest, knownDigest: digest, requestBuckets });
    let difference = { toFetch: [] as string[], toSend: [] as string[] };
    if (peerIndex.unchanged !== true || peerIndex.digest !== digest) {
      const own: EventIndexListing = indexRequest.eventReceipts
        ? await ctx.state.call<EventIndexListing>('syncIdsAll', indexRequest)
        : { ids: await ctx.state.call<string[]>('syncIdsAll', indexRequest) };
      if (requestBuckets && peerIndex.bucketRetry === true) {
        const reply = await post('/sync/ids', { ...indexRequest, knownBuckets: eventBucketDigests(own.ids) });
        difference = eventBucketDifference(own.ids, reply, own.retiredIds, discardReceipts);
      } else difference = eventIndexDifference(own.ids, digest, peerIndex, own.retiredIds, discardReceipts);
    }
    const { toFetch, toSend } = difference;
    for (let start = 0; start < toFetch.length; start += 2000) {
      const batch = toFetch.slice(start, start + 2000);
      const { ops } = await post('/sync/fetch', { ids: batch });
      signal.throwIfAborted();
      const result = await ctx.state.call<{ applied: number; conflicts?: SyncConflict[] }>('syncApplyOps', { ops });
      ctx.status.pulled += result.applied;
      pulled += result.applied;
      if (Array.isArray(result.conflicts) && result.conflicts.length)
        await ctx.sync.writeConflicts(result.conflicts, base);
    }
    for (let start = 0; start < toSend.length; start += 2000) {
      const batch = toSend.slice(start, start + 2000);
      const ops = await ctx.state.call<SyncOp[]>('syncOps', { ids: batch });
      const answer = await post('/sync/push', { ops });
      if (answer && answer.ok === false && answer.error === 'clock-skew')
        throw Error(String(answer.detail || t('对端时钟与推送数据不一致。')));
      ctx.status.pushed += ops.length;
      pushed += ops.length;
    }
  }
  if (peerIndex.scheduleChoices === 1 || peerIndex.scheduleChoices === 2) {
    await ctx.sync.promoteLegacyDecisions();
    const own = await ctx.state.call<SyncDecision[]>('syncDecisions');
    const supportsRounds = peerIndex.scheduleChoices === 2;
    const remote = (await post('/sync/decisions', { choiceRounds: supportsRounds ? 1 : undefined, studyChanges }))
      .decisions;
    const errors = new Set<string>();
    const compatible = studyChanges ? own : own.filter(item => !isStudyDecision(item));
    const sendList = supportsRounds ? compatible : compatible.filter(item => !item.round);
    if (sendList.length !== compatible.length) errors.add(t('对端需更新才能接收再次选择的排程。'));
    for (let i = 0; i < sendList.length; i += 200) {
      const result = await post('/sync/decisions', { decisions: sendList.slice(i, i + 200) });
      for (const error of result.errors || []) errors.add(String(error));
    }
    if (Array.isArray(remote))
      for (let i = 0; i < remote.length; i += 200) {
        signal.throwIfAborted();
        const result = await ctx.state.call<{ errors?: unknown[] }>('syncApplyDecisions', {
          decisions: remote.slice(i, i + 200),
        });
        for (const error of result.errors || []) errors.add(String(error));
      }
    if (errors.size) throw Error([...errors].join(' '));
  }
  if (ping.settingsSync === 1) {
    try {
      const ownSnapshots = await ctx.state.call<SettingsSnapshot[]>('syncSettingsExport', {
        deviceId: ctx.identity.deviceId,
      });
      const reply = await post('/sync/settings', { snapshots: ownSnapshots, peer: ctx.identity.deviceName });
      signal.throwIfAborted();
      const received = await ctx.state.call<SettingsReceiveResult>('syncSettingsReceive', {
        snapshots: Array.isArray(reply?.snapshots) ? reply.snapshots : [],
        peer: base,
        deviceId: ctx.identity.deviceId,
      });
      const remoteApplied = Array.isArray(reply?.received?.applied) ? reply.received.applied.length : 0;
      const localApplied = received.applied.length;
      const conflictCount = received.conflicts.length;
      if (localApplied || remoteApplied || conflictCount) {
        settingsSummary =
          t(' · 设置拉取 {0} / 推送 {1}', localApplied, remoteApplied) +
          (conflictCount ? t(' / 冲突 {0}', conflictCount) : '');
        ctx.log.writeLog(
          t('设置同步'),
          JSON.stringify({ peer: base, localApplied, remoteApplied, conflicts: conflictCount }),
        );
      }
    } catch (error) {
      signal.throwIfAborted();
      ctx.log.recordFailure('settings', base, '', syncErrorMessage(error));
      ctx.log.writeLog(t('设置同步失败 {0}', base), error);
    }
  }
  signal.throwIfAborted();
  if (contentError) throw contentError;
  ctx.status.at = Date.now();
  ctx.status.lastOk = Date.now();
  ctx.sync.saveLastOk(ctx.status.lastOk);
  await ctx.sync.refreshPendingCounts();
  if (pulled > 0 || pushed > 0 || contentSummary || settingsSummary) {
    const signature = 'ok:' + base + ':' + pulled + ':' + pushed + contentSummary + settingsSummary;
    if (signature !== ctx.log.getLastLogSignature()) {
      ctx.log.setLastLogSignature(signature);
      ctx.log.pushSyncLog({
        at: Date.now(),
        peer: base,
        ok: true,
        pulled,
        pushed,
        ms: Date.now() - startedAt,
        message: t('拉取 {0} 条 / 推送 {1} 条{2}{3}', pulled, pushed, contentSummary, settingsSummary),
      });
    }
  }
  return { deviceId: String(ping.deviceId || '') };
}
