/** 两条事件传输路径共用回执校验。接收成功不代表所有事件已经应用。 */
import { t } from '../../core/i18n';
import type { SyncOpRequest } from '../../core/action-contracts';
import type { SyncConflict } from '../op-reducers';
import type { PeerSyncContext } from './peer-protocol';
type Post = (path: string, body: unknown) => Promise<unknown>;

export async function pushEvents(
  ctx: PeerSyncContext,
  post: Post,
  batch: { ops: unknown[]; deviceId?: string; opIndex?: string; opSeq?: number },
) {
  const progress = ctx.sync.delivery;
  if (progress) progress.awaiting = batch.ops.length;
  const answer = (await post('/sync/push', batch)) as {
    ok?: boolean;
    applied?: number;
    error?: string;
    detail?: string;
  } | null;
  if (answer?.ok === false && answer.error === 'clock-skew')
    throw Error(String(answer.detail || t('对端时钟与推送数据不一致。')));
  if (
    !answer ||
    answer.ok === false ||
    (answer.ok !== true && (!Number.isSafeInteger(answer.applied) || answer.applied! < 0))
  )
    throw Error(t('同步数据无效。'));
  if (progress) {
    progress.awaiting = 0;
    progress.received = (progress.received ?? 0) + batch.ops.length;
  }
  ctx.status.pushed += batch.ops.length;
}

export async function streamSync(
  ctx: PeerSyncContext,
  post: <T = unknown>(path: string, body: unknown) => Promise<T>,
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
  const stream: { call: SyncOpRequest } = ctx.state;
  const page = { limit: 2000, ...(options.studyChanges ? { studyChanges: 1 as const } : {}) };

  let cursor = await stream.call('syncOpCursor', {
    deviceId: options.peerDevice,
    indexId: options.peerIndex,
  });
  if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > options.peerSeq) cursor = 0;
  for (;;) {
    const reply = await post<{ ops?: unknown[]; nextSeq?: unknown; more?: unknown }>('/sync/ops/stream', {
      ...page,
      sinceSeq: cursor,
      indexId: options.peerIndex,
    });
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
    await stream.call('syncOpCursor', { deviceId: options.peerDevice, indexId: options.peerIndex, seq: cursor });
    if (reply?.more !== true) break;
  }

  let send = options.peerCursor;
  if (!Number.isSafeInteger(send) || send < 0 || send > options.ownMaxSeq) send = 0;
  for (;;) {
    const window = await stream.call('syncOpsStream', {
      ...page,
      sinceSeq: send,
      indexId: options.ownIndex,
    });
    const ops = Array.isArray(window?.ops) ? window.ops : [];
    const next = Number(window?.nextSeq ?? send);
    if (!Number.isSafeInteger(next) || next < send) break;
    if (ops.length || next > send) {
      await pushEvents(ctx, post, {
        ops,
        deviceId: ctx.identity.deviceId,
        opIndex: options.ownIndex,
        opSeq: next,
      });
      pushed += ops.length;
    }
    if (next <= send) break;
    send = next;
    if (window?.more !== true) break;
  }
  return { pulled, pushed };
}
