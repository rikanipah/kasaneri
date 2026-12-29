/** 生成与校验同步请求签名，拦截时钟偏差和重放。 */
import { createHash, createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { getRustCore } from '../../core/rust-core';
import { createNonceInserter } from '../store';

export const SYNC_CLOCK_TOLERANCE_MS = 2 * 60 * 1000;
export const SYNC_PROTOCOL_HEADER = 'x-sync-protocol';

export interface PairMessagePayload {
  deviceId?: unknown;
  name?: unknown;
  port?: unknown;
  addresses?: unknown;
  decision?: unknown;
  requestId?: unknown;
  proof?: unknown;
}

export interface PairResponse {
  ok?: boolean;
  accepted?: boolean;
  requestId?: string;
  proof?: string;
}

/** 配对响应绑定本次随机挑战和设备标识，不复用普通请求的签名格式。 */
export function deviceProof(passphrase: string, challenge: string, deviceId: string): string {
  const core = getRustCore();
  if (core && typeof core.syncDeviceProof === 'function') {
    return core.syncDeviceProof(passphrase, challenge, deviceId);
  }
  return createHmac('sha256', passphrase)
    .update(JSON.stringify(['kasaneri-device-v1', challenge, deviceId]))
    .digest('hex');
}
const timeHeader = 'x-sync-time';
const nonceHeader = 'x-sync-nonce';
const tokenHeader = 'x-sync-token';

export function syncToken(passphrase: string, method: string, path: string, body: string): string {
  const core = getRustCore();
  if (core && typeof core.syncTokenV1 === 'function') {
    return core.syncTokenV1(passphrase, method, path, body);
  }
  const key = createHash('sha256')
    .update('ir-sync-v1:' + passphrase)
    .digest();
  return createHmac('sha256', key)
    .update(method + ' ' + path + ' ' + body)
    .digest('hex');
}

export function requestToken(
  passphrase: string,
  method: string,
  path: string,
  body: string,
  timestamp: string,
  nonce: string,
): string {
  const core = getRustCore();
  if (core && typeof core.syncRequestTokenV2 === 'function') {
    return core.syncRequestTokenV2(passphrase, method, path, body, timestamp, nonce);
  }
  const key = createHash('sha256')
    .update('ir-sync-v2:' + passphrase)
    .digest();
  return createHmac('sha256', key)
    .update(JSON.stringify([method, path, body, timestamp, nonce]))
    .digest('hex');
}

export function signedSyncHeaders(
  passphrase: string,
  method: string,
  path: string,
  body: string,
  now = Date.now(),
): Record<string, string> {
  const timestamp = String(now),
    nonce = randomUUID();
  return {
    [SYNC_PROTOCOL_HEADER]: '2',
    [timeHeader]: timestamp,
    [nonceHeader]: nonce,
    [tokenHeader]: requestToken(passphrase, method, path, body, timestamp, nonce),
  };
}

function matchesToken(value: unknown, expected: string): boolean {
  return (
    typeof value === 'string' &&
    /^[a-f0-9]{64}$/u.test(value) &&
    timingSafeEqual(Buffer.from(value, 'hex'), Buffer.from(expected, 'hex'))
  );
}

export function createSyncRequestVerifier(noncesPath: string, clock = Date.now) {
  const rememberNonce = createNonceInserter(noncesPath, SYNC_CLOCK_TOLERANCE_MS);
  const verify = (
    headers: IncomingHttpHeaders,
    passphrase: string,
    method: string,
    path: string,
    body: string,
  ): 0 | 401 | 408 | 409 => {
    const protocol = headers[SYNC_PROTOCOL_HEADER];
    if (protocol === undefined) {
      if (!passphrase || matchesToken(headers[tokenHeader], syncToken(passphrase, method, path, body))) return 0;
      return 401;
    }
    const timestamp = headers[timeHeader],
      nonce = headers[nonceHeader];
    if (
      protocol !== '2' ||
      typeof timestamp !== 'string' ||
      !/^\d{1,16}$/u.test(timestamp) ||
      typeof nonce !== 'string' ||
      !/^[-a-f0-9]{36}$/u.test(nonce) ||
      !matchesToken(headers[tokenHeader], requestToken(passphrase, method, path, body, timestamp, nonce))
    )
      return 401;
    const now = clock(),
      sentAt = Number(timestamp);
    if (!Number.isSafeInteger(sentAt) || Math.abs(now - sentAt) > SYNC_CLOCK_TOLERANCE_MS) return 408;
    return rememberNonce(nonce, sentAt, now) ? 0 : 409;
  };
  return Object.assign(verify, { close: rememberNonce.close });
}
