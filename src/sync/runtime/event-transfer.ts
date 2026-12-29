/** 两条事件传输路径共用回执校验。接收成功不代表所有事件已经应用。 */
import { callRustDomain } from '../../core/rust-core';
import { t } from '../../core/i18n';
import type { SyncOpRequest } from '../../core/action-contracts';
import type { SyncConflict } from '../op-reducers';
import type { PeerSyncContext } from './peer-protocol';
type Post = (path: string, body: unknown) => Promise<unknown>;

type StreamPage = { ops?: unknown[]; nextSeq?: unknown; more?: unknown; indexId?: unknown; reset?: unknown };
function checkedPage(reply: StreamPage, expected: string, cursor: number) {
  const ops = reply?.ops;
  if (!Array.isArray(ops) || ops.some(op => !op || typeof op !== 'object' || Array.isArray(op)))
    throw Error(t('同步数据无效。'));
  const { indexId, reset, nextSeq, more } = reply;
  const plan = callRustDomain<{ next: number; advance: boolean; more: boolean }>('planSyncEventPage', {
    expected, cursor, count: ops.length, indexId, reset, nextSeq, more,
  });
  return { ops, ...plan };
}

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
  if (!answer) throw Error(t('同步数据无效。'));
  const { ok, applied, error } = answer;
  if (!callRustDomain<boolean>('checkSyncPushAck', { ok, applied, error }))
    throw Error(String(answer.detail || t('对端时钟与推送数据不一致。')));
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
    const reply = await post<StreamPage>('/sync/ops/stream', {
      ...page,
      sinceSeq: cursor,
      indexId: options.peerIndex,
    });
    signal.throwIfAborted();
    const { ops, advance, next, more } = checkedPage(reply, options.peerIndex, cursor);
    if (!advance) break;
    const result = await ctx.state.call<{ applied: number; savedSeq: number; conflicts?: SyncConflict[] }>(
      'syncApplyOps', { ops, peer: base, cursor: { deviceId: options.peerDevice, indexId: options.peerIndex, seq: next } },
    );
    if (!Number.isSafeInteger(result.savedSeq) || result.savedSeq < next) throw Error(t('同步游标异常。'));
    ctx.status.pulled += result.applied;
    pulled += result.applied;
    if (result.conflicts?.length) await ctx.sync.writeConflicts(result.conflicts, base, options.peerDevice);
    signal.throwIfAborted();
    cursor = next;
    if (!more) break;
  }

  let send = options.peerCursor;
  if (!Number.isSafeInteger(send) || send < 0 || send > options.ownMaxSeq) send = 0;
  for (;;) {
    const window = await stream.call('syncOpsStream', {
      ...page,
      sinceSeq: send,
      indexId: options.ownIndex,
    });
    signal.throwIfAborted();
    const { ops, advance, next, more } = checkedPage(window, options.ownIndex, send);
    if (!advance) break;
    await pushEvents(ctx, post, { ops, deviceId: ctx.identity.deviceId, opIndex: options.ownIndex, opSeq: next });
    pushed += ops.length;
    send = next;
    if (!more) break;
  }
  return { pulled, pushed };
}
