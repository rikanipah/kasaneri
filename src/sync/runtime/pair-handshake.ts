/** 双向配对握手协议：绑定单次请求标识与身份证明，明确区分送达与同意。 */
import { timingSafeEqual } from 'node:crypto';
import { callRustDomain } from '../../core/rust-core';
import { t } from '../../core/i18n';
import type { PairedDevice, PairNotice } from '../../core/model';
import {
  deviceProof,
  defaultSyncPort,
  isLanAddress,
  localAddresses,
  type PairMessagePayload,
  type PairResponse,
  syncPeerPost,
} from '../auth-transport';
import type { OutgoingPairState, RuntimeState } from './state-store';

export const PAIR_OUTGOING_TTL_MS = 120_000;
const UUID_RE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value);
}

export function makePairProof(secret: string, requestId: string, deviceId: string): string {
  return deviceProof(secret, requestId, deviceId);
}

export function verifyPairProof(secret: string, requestId: string, deviceId: string, proof: unknown): boolean {
  if (typeof proof !== 'string' || !/^[a-f0-9]{64}$/.test(proof) || !isUuid(requestId) || !isUuid(deviceId)) {
    return false;
  }
  return timingSafeEqual(Buffer.from(proof, 'hex'), Buffer.from(deviceProof(secret, requestId, deviceId), 'hex'));
}

export function localPairAddresses(port: number): string[] {
  return localAddresses().map(item => `${item.address}:${port}`);
}

export function recordPairNotice(state: RuntimeState, notice: PairNotice): void {
  state.pairNotices.unshift(notice);
  if (state.pairNotices.length > 16) state.pairNotices.length = 16;
}

export function pruneOutgoingPairs(state: RuntimeState, now = Date.now()): void {
  for (const [id, item] of state.outgoingPairRequests) {
    if (item.expiresAt <= now) {
      state.outgoingPairRequests.delete(id);
      recordPairNotice(state, { deviceId: id, name: item.name, kind: 'expired', at: now });
    }
  }
}

export function isPeerAddressRecorded(recorded: Iterable<string>, candidateIps: string[], port: number): boolean {
  return callRustDomain<boolean>('peerAddressRecorded', {
    recorded: [...recorded],
    candidates: candidateIps,
    port,
    defaultPort: defaultSyncPort(),
  });
}

export type { PairMessagePayload, PairResponse };

export async function sendPairMessage(
  address: string,
  secret: string,
  payload: PairMessagePayload,
  signal?: AbortSignal,
  timeoutMs = 5000,
): Promise<PairResponse> {
  signal?.throwIfAborted();
  const request = new AbortController();
  const abort = () => request.abort();
  const timer = setTimeout(abort, timeoutMs).unref();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return (await syncPeerPost(address, secret)('/sync/pair-request', payload, request.signal)) ?? {};
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
}

export function promoteOutgoingPair(state: RuntimeState, sent: OutgoingPairState): PairedDevice | null {
  const before = state.devices.list();
  const existing = before.find(d => d.deviceId === sent.deviceId);
  if (existing) {
    state.outgoingPairRequests.delete(sent.deviceId);
    state.pairRequests.delete(sent.deviceId);
    return existing;
  }
  const used = new Set(before.flatMap(d => d.addresses));
  if (sent.addresses.some(a => used.has(a))) return null;
  const entry: PairedDevice = {
    deviceId: sent.deviceId,
    name: sent.name,
    addresses: sent.addresses,
    paused: false,
    verifiedAt: sent.verifiedAt,
    lastAddress: sent.lastAddress,
  };
  state.devices.replace([...before, entry]);
  state.outgoingPairRequests.delete(sent.deviceId);
  state.pairRequests.delete(sent.deviceId);
  state.resendPendingShares?.(sent.deviceId);
  return entry;
}

export async function handleIncomingPairRequest(
  state: RuntimeState,
  payload: PairMessagePayload,
  remoteIp: string,
  verifyPeer: (address: string, id: string, secret: string, signal: AbortSignal) => Promise<void>,
  normalizeAddress: (value: string) => string,
): Promise<PairResponse> {
  const deviceId = typeof payload.deviceId === 'string' ? payload.deviceId.trim().toLowerCase() : '';
  if (!isUuid(deviceId)) throw Error(t('设备标识无效。'));
  if (deviceId === state.deviceId) return { ok: true };

  const now = Date.now();
  pruneOutgoingPairs(state, now);
  const decisionRaw = typeof payload.decision === 'string' ? payload.decision.trim().toLowerCase() : 'request';
  const decision = ['request', 'accepted', 'rejected', 'cancelled'].includes(decisionRaw) ? decisionRaw : 'request';
  const requestId = typeof payload.requestId === 'string' ? payload.requestId.trim().toLowerCase() : '';

  if (decision === 'cancelled') {
    const pending = state.pairRequests.get(deviceId);
    if (pending && (!pending.requestId || !requestId || pending.requestId === requestId)) {
      state.pairRequests.delete(deviceId);
    }
    return { ok: true };
  }

  if (decision === 'accepted' || decision === 'rejected') {
    const sent = state.outgoingPairRequests.get(deviceId);
    if (
      !sent ||
      sent.expiresAt <= now ||
      sent.secret !== state.passphrase ||
      !requestId ||
      sent.requestId !== requestId ||
      !verifyPairProof(state.passphrase, sent.requestId, deviceId, payload.proof)
    ) {
      throw Error(t('设备请求已失效或已处理。'));
    }
    if (decision === 'rejected') {
      state.outgoingPairRequests.delete(deviceId);
      recordPairNotice(state, { deviceId, name: sent.name, kind: 'rejected', at: now });
      return { ok: true };
    }
    const controller = new AbortController();
    await verifyPeer(sent.lastAddress, deviceId, state.passphrase, controller.signal);
    if (state.outgoingPairRequests.get(deviceId) !== sent || state.passphrase !== sent.secret) {
      throw Error(t('设备状态已经改变，请刷新。'));
    }
    const promoted = promoteOutgoingPair(state, sent);
    if (!promoted) throw Error(t('该设备或地址已登记。'));
    return {
      ok: true,
      accepted: true,
      requestId: sent.requestId,
      proof: makePairProof(state.passphrase, sent.requestId, state.deviceId),
    };
  }

  if (state.devices.list().some(d => d.deviceId === deviceId)) {
    state.pairRequests.delete(deviceId);
    state.resendPendingShares?.(deviceId);
    return isUuid(requestId)
      ? { ok: true, accepted: true, requestId, proof: makePairProof(state.passphrase, requestId, state.deviceId) }
      : { ok: true, accepted: true };
  }

  const outgoing = state.outgoingPairRequests.get(deviceId);
  if (outgoing && outgoing.expiresAt > now && outgoing.secret === state.passphrase) {
    const controller = new AbortController();
    await verifyPeer(outgoing.lastAddress, deviceId, state.passphrase, controller.signal);
    if (state.outgoingPairRequests.get(deviceId) === outgoing && state.passphrase === outgoing.secret) {
      const promoted = promoteOutgoingPair(state, outgoing);
      if (promoted) {
        return isUuid(requestId)
          ? { ok: true, accepted: true, requestId, proof: makePairProof(state.passphrase, requestId, state.deviceId) }
          : { ok: true, accepted: true };
      }
    }
  }

  const name =
    typeof payload.name === 'string' && payload.name.trim() ? payload.name.trim().slice(0, 80) : deviceId.slice(0, 8);
  const port = Number(payload.port);
  const rawList = Array.isArray(payload.addresses)
    ? payload.addresses.filter((a: unknown): a is string => typeof a === 'string' && !!a.trim())
    : [];
  const merged: string[] = [];
  if (
    remoteIp &&
    Number.isSafeInteger(port) &&
    port >= 1 &&
    port <= 65535 &&
    (isLanAddress(remoteIp) || remoteIp.startsWith('100.'))
  ) {
    try {
      merged.push(normalizeAddress(`${remoteIp}:${port}`));
    } catch {
      // 忽略无效远端 IP
    }
  }
  for (const addr of rawList) {
    try {
      const clean = normalizeAddress(addr);
      if (clean && !merged.includes(clean)) merged.push(clean);
    } catch {
      // 忽略单条无效地址
    }
  }
  if (!merged.length) throw Error(t('请输入设备名和 1 至 8 个主机名或 IP 地址，端口可选。'));
  state.pairRequests.set(deviceId, {
    deviceId,
    name,
    addresses: merged.slice(0, 8),
    receivedAt: now,
    ...(isUuid(requestId) ? { requestId } : {}),
  });
  return { ok: true };
}
