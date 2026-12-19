// 请求沿用已配对设备的签名通道。每块响应独立认证，绑定本次请求、共享授权和偏移。
import { createCipheriv, createDecipheriv, createHmac, randomBytes, randomUUID } from 'node:crypto';
import type { RestoreBlock, RestoreChannel, ShareRoute } from '../../core/model';
import { restoreNotice } from './error-message';
import { syncPeerPost } from './peers';
import { libraryDeclaration } from './sync-request';
export const restorePath = '/sync/restore/block';
const key = (secret: string) => createHmac('sha256', secret).update('kasaneri-restore-block-v1').digest();
const aad = (route: ShareRoute, challenge: string, offset: number, from: string | null) =>
  Buffer.from(
    JSON.stringify([route.sharedId, route.deviceId, route.targetId, route.inviteId, challenge, offset, from]),
  );
export async function serveRestore(
  read: RestoreChannel['read'],
  route: ShareRoute,
  secret: string,
  generation: string | undefined,
  payload: unknown,
) {
  const { challenge, offset, restoreGeneration } = payload as {
    challenge?: unknown;
    offset?: unknown;
    restoreGeneration?: unknown;
  };
  if (
    typeof challenge !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(challenge) ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    (restoreGeneration !== undefined &&
      (typeof restoreGeneration !== 'string' || !/^[a-f0-9]{64}$/.test(restoreGeneration)))
  )
    throw Error(restoreNotice());
  const from = restoreGeneration ?? null;
  const block = generation ? await read(route.sharedId, generation, from, offset) : null;
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key(secret), iv);
  cipher.setAAD(aad(route, challenge, offset, from));
  const bytes = Buffer.concat([cipher.update(JSON.stringify(block)), cipher.final()]);
  return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), body: bytes.toString('base64') };
}
export async function pullRestore(
  receive: RestoreChannel['receive'],
  route: ShareRoute,
  base: string,
  secret: string,
  version: string,
  call: Parameters<typeof libraryDeclaration>[0],
  signal: AbortSignal,
  check: (commit?: boolean) => void,
) {
  const declaration = await libraryDeclaration(call);
  const from = declaration.restoreGeneration ?? null;
  const post = syncPeerPost(base, secret, route.targetId);
  return receive(
    route.sharedId,
    from,
    async offset => {
      check();
      const challenge = randomUUID();
      const deadline = new AbortController();
      const abort = () => deadline.abort();
      const timer = setTimeout(abort, 45000).unref();
      signal.addEventListener('abort', abort, { once: true });
      const reply = await post(
        restorePath,
        { share: route, data: { ...declaration, version, challenge, offset } },
        deadline.signal,
      ).finally(() => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
      });
      if (typeof reply?.body !== 'string' || reply.body.length > 1100000) throw Error(restoreNotice());
      const decipher = createDecipheriv('aes-256-gcm', key(secret), Buffer.from(reply.iv, 'base64'));
      decipher.setAAD(aad(route, challenge, offset, from));
      decipher.setAuthTag(Buffer.from(reply.tag, 'base64'));
      const bytes = Buffer.concat([decipher.update(Buffer.from(reply.body, 'base64')), decipher.final()]);
      return JSON.parse(bytes.toString()) as RestoreBlock | null;
    },
    check,
  );
}
