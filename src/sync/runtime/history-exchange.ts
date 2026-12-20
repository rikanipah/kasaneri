/** 先独立读取双方凭据，再提交差集，避免当前回合的写入移动下一页位置。 */
import { t } from '../../core/i18n';

type Page = { items?: unknown[]; more?: boolean; applied: number };
type Send = (input: unknown) => Promise<Page>;
async function snapshot(send: Send, kind: string) {
  const items = new Map<string, unknown>();
  let offset = 0;
  for (;;) {
    const page = await send({ kind, offset });
    if (
      !Array.isArray(page?.items) ||
      page.items.length > 64 ||
      typeof page.more !== 'boolean' ||
      (page.more && page.items.length !== 64)
    )
      throw Error(t('同步数据无效。'));
    for (const item of page.items) items.set(JSON.stringify(item), item);
    if (!page.more) return items;
    offset += page.items.length;
  }
}

async function transfer(send: Send, kind: string, from: Map<string, unknown>, to: Map<string, unknown>) {
  const batch = [];
  let bytes = 2;
  for (const [key, item] of from) {
    if (to.has(key)) continue;
    const size = Buffer.byteLength(key);
    if (batch.length === 64 || (batch.length && bytes + 1 + size > 28000)) {
      await send({ kind, items: batch.splice(0) });
      bytes = 2;
    }
    bytes += size + (batch.length ? 1 : 0);
    batch.push(item);
  }
  if (batch.length || kind === 'decisions') await send({ kind, items: batch });
}

export async function exchangeHistory(
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
  post: (path: string, body: unknown) => Promise<unknown>,
  signal: AbortSignal,
  kind: 'markers' | 'decisions',
) {
  const local: Send = input => {
    signal.throwIfAborted();
    return call<Page>('syncHistoryExchange', input);
  };
  const peer: Send = async input => (await post('/sync/clear-history', { exchange: input })) as Page;
  const [own, remote] = await Promise.all([snapshot(local, kind), snapshot(peer, kind)]);
  await transfer(local, kind, remote, own);
  await transfer(peer, kind, own, remote);
}
