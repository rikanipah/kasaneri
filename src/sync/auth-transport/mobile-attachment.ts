/** 手机只在已确认版本上追加附件。原件校验落盘后才接收引用它的正文版本。 */
import { isVersionId, makeContentVersion, type ContentVersion } from '../content-sync';
import type { SyncRequest } from './sync-request';

import { requestToken } from './request-auth';

export async function mobileCacheCheck(payload: SyncRequest, secret: string, call: Call) {
  const { ids, challenge } = payload;
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 64 ||
    !ids.every(isVersionId) ||
    typeof challenge !== 'string' ||
    !/^[a-f0-9-]{36}$/.test(challenge)
  )
    return null;
  const unused = await call<string[]>('syncCacheCandidates', { ids });
  return {
    unused,
    proof: requestToken(secret, 'CACHE', '/sync/content/asset', ids.join(','), unused.join(','), challenge),
  };
}

export const mobileAttachmentPath = '/sync/content/mobile-attachment';
export const mobileTextPath = '/sync/content/mobile-text';
type Call = <T = unknown>(action: string, input: unknown) => Promise<T>;
type Text = { title: string; content: string; answer: string };
const same = (a: Text, b: Text) => a?.title === b.title && a.content === b.content && a.answer === b.answer;
const limit = 200 * 1024 * 1024;

function assetRefs(text: string): string[] | null {
  const pattern = /!\[\[asset:([a-f0-9]{64})(?:\|[^\]\r\n]*)?\]\]/gu;
  if (text.replace(pattern, '').includes('asset:')) return null;
  return Array.from(text.matchAll(pattern), m => m[0]);
}

/** 手机在已确认版本上修订标题、正文或答案；若桌面已先行改动则拒绝覆写，交由冲突流程处理。 */
export async function receiveMobileText(input: SyncRequest, call: Call) {
  const { node, parent, title, content, answer } = input;
  if (
    typeof node !== 'string' ||
    !node ||
    !isVersionId(parent) ||
    typeof title !== 'string' ||
    typeof content !== 'string' ||
    typeof answer !== 'string'
  )
    return null;
  const [base] = await call<ContentVersion[]>('syncContentRead', { ids: [parent] });
  if (
    !base?.value ||
    base.nodeId !== node ||
    base.id !== parent ||
    base.value.kind === 'folder' ||
    base.value.sourceId ||
    base.value.anchor
  )
    return null;
  if (title === base.value.title && content === base.value.content && answer === base.value.answer) return null;
  if (title.includes('asset:')) return null;
  const oldFront = assetRefs(base.value.content);
  const newFront = assetRefs(content);
  const oldBack = assetRefs(base.value.answer);
  const newBack = assetRefs(answer);
  if (!oldFront || !newFront || !oldBack || !newBack) return null;
  const knownAssets = new Set([...oldFront, ...oldBack]);
  if ([...newFront, ...newBack].some(ref => !knownAssets.has(ref))) return null;
  const current = () => call<Text>('get', { id: node });
  if (!same(await current(), base.value)) return null;
  const value = { ...base.value, title, content, answer };
  const version = makeContentVersion(node, [parent], value, Date.now());
  await call('syncContentReceive', { versions: [version] });
  await call('syncContentApply', {});
  return same(await current(), value) ? { id: version.id } : null;
}

function additions(before: string, after: string) {
  const pattern = /!\[\[asset:([a-f0-9]{64})(?:\|[^\]\r\n]*)?\]\]/gu;
  if (before.replace(pattern, '').includes('asset:') || after.replace(pattern, '').includes('asset:')) return null;
  const old = Array.from(before.matchAll(pattern), m => m[0]);
  const added: string[] = [];
  let pos = 0;
  for (const m of after.matchAll(pattern)) {
    if (m[0] === old[pos]) pos++;
    else added.push(m[1]);
  }
  return pos === old.length ? added : null;
}

export async function receiveMobileAttachment(input: SyncRequest & { chunk?: unknown; step?: unknown }, call: Call) {
  const { node, parent, id, step, chunk, content, answer } = input;
  if (typeof node !== 'string' || !node || !isVersionId(parent)) return null;
  const [base] = await call<ContentVersion[]>('syncContentRead', { ids: [parent] });
  if (
    !base?.value ||
    base.nodeId !== node ||
    base.id !== parent ||
    base.value.kind === 'folder' ||
    base.value.sourceId ||
    base.value.anchor
  )
    return null;
  const current = () => call<Text>('get', { id: node });
  if (!same(await current(), base.value)) return null;
  const read = (key: string) => call<{ size: number } | null>('syncContentAssetRead', { id: key, offset: 0 });
  if (step === 'probe' || step === 'write') {
    if (!isVersionId(id)) return null;
    if (step === 'probe') {
      const local = await read(id);
      if (local) return { done: true, nextOffset: local.size };
      const partial = await call<{ offset: number } | null>('syncContentAssetResume', { id });
      return { done: false, nextOffset: partial?.offset ?? 0 };
    }
    if (
      !chunk ||
      typeof chunk !== 'object' ||
      !('size' in chunk) ||
      typeof chunk.size !== 'number' ||
      chunk.size > limit ||
      !('mime' in chunk) ||
      typeof chunk.mime !== 'string' ||
      !/^(?:image\/(?:png|jpeg|webp|gif)|(?:audio|video)\/[a-z0-9.+-]+|application\/octet-stream)$/u.test(chunk.mime) ||
      !('filename' in chunk) ||
      typeof chunk.filename !== 'string' ||
      !/^[a-f0-9]{64}\.(?:bin|jpeg|png|webp|gif|mp4|mpeg|mp3|ogg|wav|webm|flac|aac|m4a|mkv|mov)$/u.test(
        chunk.filename,
      ) ||
      !chunk.filename.startsWith(id + '.')
    )
      return null;
    if ('offset' in chunk && chunk.offset === 0 && (await read(id))) return null;
    return call('syncContentAssetReceive', { id, chunk });
  }
  if (step !== 'commit' || typeof content !== 'string' || typeof answer !== 'string') return null;
  const front = additions(base.value.content, content),
    back = additions(base.value.answer, answer);
  if (!front || !back || !(front.length + back.length)) return null;
  const ids = new Set([...front, ...back]);
  if (ids.size > 128) return null;
  for (const key of ids) if (!(await read(key))) return null;
  const value = { ...base.value, content, answer };
  if (!same(await current(), base.value)) return null;
  const version = makeContentVersion(node, [parent], value, Date.now());
  await call('syncContentReceive', { versions: [version] });
  await call('syncContentApply', {});
  return same(await current(), value) ? { id: version.id } : null;
}
