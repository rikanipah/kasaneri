/** 全局设置沿用原协议，新布局的牌组覆盖按字节分包，给签名请求和多库路由预留空间。 */
import { t } from '../../core/i18n';
import type { SettingsSnapshot, SettingsReceiveResult } from '../../core/model';
import { countSettingsConflicts } from '../../core/sync-conflict-counts';

import { exchangeWholeSettings, recordReceived } from './whole-settings';

type ConflictKey = { local: Pick<SettingsSnapshot, 'key'> };
type Reply = { snapshots?: SettingsSnapshot[]; received: SettingsReceiveResult; whole?: unknown };
type Call = <T>(action: string, payload: unknown) => Promise<T>;
type Post = (path: string, body: unknown) => Promise<Reply>;
type Identity = { deviceName: string; deviceId: string };

export async function exchangeSettings(
  call: Call,
  post: Post,
  peer: string,
  identity: Identity,
  signal: AbortSignal,
  decks: boolean,
  whole = false,
) {
  const { deviceId, deviceName } = identity;
  const keys: ConflictKey[] = [];
  const wholeResult = whole ? await exchangeWholeSettings(call, post, peer, identity, signal, keys) : null;
  if (wholeResult) {
    const deck = decks
      ? await exchangeDeckSettings(call, post, peer, identity, signal, keys)
      : { pulled: 0, pushed: 0 };
    return {
      localApplied: deck.pulled + wholeResult.pulled,
      remoteApplied: deck.pushed + wholeResult.pushed,
      conflictCount: countSettingsConflicts(keys),
    };
  }
  const snapshots = await call<SettingsSnapshot[]>('syncSettingsExport', { deviceId });
  const reply = await post('/sync/settings', { snapshots, peer: deviceName });
  signal.throwIfAborted();
  const pulled = recordReceived(
    keys,
    await call<SettingsReceiveResult>('syncSettingsReceive', {
      snapshots: Array.isArray(reply?.snapshots) ? reply.snapshots : [],
      peer,
      deviceId,
    }),
  );
  const deck = decks ? await exchangeDeckSettings(call, post, peer, identity, signal, keys) : { pulled: 0, pushed: 0 };
  return {
    localApplied: deck.pulled + pulled,
    remoteApplied: deck.pushed + (Array.isArray(reply?.received?.applied) ? reply.received.applied.length : 0),
    conflictCount: countSettingsConflicts(keys),
  };
}

function* pages(items: SettingsSnapshot[]) {
  let chunk: SettingsSnapshot[] = [],
    bytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item)) + 1;
    if (size > 24576) throw Error(t('同步设置批次无效。'));
    if (bytes + size > 24576 || chunk.length >= 256) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push(item);
    bytes += size;
  }
  if (chunk.length) yield chunk;
}

async function exchangeDeckSettings(
  call: Call,
  post: Post,
  peer: string,
  identity: Identity,
  signal: AbortSignal,
  keys: ConflictKey[],
) {
  const meta = { deckSettings: 1, deviceId: identity.deviceId };
  const own = await call<SettingsSnapshot[]>('syncSettingsExport', meta);
  const summary = { pushed: 0, pulled: 0 };
  for (const snapshots of pages(own)) {
    signal.throwIfAborted();
    const { received } = await post('/sync/settings', {
      deckSettings: 1,
      pushOnly: true,
      snapshots,
      peer: identity.deviceName,
    });
    if (received.rejected) throw Error(t('同步设置批次无效。'));
    summary.pushed += received.applied.length;
  }
  const reply = await post('/sync/settings', { deckSettings: 1, snapshots: [], peer: identity.deviceName });
  if (!Array.isArray(reply.snapshots)) throw Error(t('同步设置批次无效。'));
  for (const snapshots of pages(reply.snapshots)) {
    signal.throwIfAborted();
    const received = await call<SettingsReceiveResult>('syncSettingsReceive', { ...meta, snapshots, peer });
    if (received.rejected) throw Error(t('同步设置批次无效。'));
    summary.pulled += recordReceived(keys, received);
  }
  return summary;
}
