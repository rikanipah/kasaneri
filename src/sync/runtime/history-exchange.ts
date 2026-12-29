/** 先独立读取双方凭据，再提交差集，避免当前回合的写入移动下一页位置。 */
import { callRustDomain } from '../../core/rust-core';
import { t } from '../../core/i18n';

type Page = { items?: unknown[]; more?: boolean; applied: number };
type Send = (input: unknown) => Promise<Page>;
type ReceiptKey = [string, number];
type Plan = { pull: number[][]; push: number[][] };

async function snapshot(send: Send, kind: string) {
  const items: unknown[] = [];
  const keys: ReceiptKey[] = [];
  for (;;) {
    const page = await send({ kind, offset: items.length });
    if (!Array.isArray(page?.items) || page.items.length > 64) throw Error(t('同步数据无效。'));
    const indexed = callRustDomain<ReceiptKey[]>('indexClearReceiptPage', {
      items: page.items.map(item => JSON.stringify(item)), more: page.more,
    });
    items.push(...page.items);
    keys.push(...indexed);
    if (!page.more) return { items, keys };
  }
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
  const plan = callRustDomain<Plan>('planClearReceiptExchange', { kind, own: own.keys, remote: remote.keys });
  for (const batch of plan.pull) await local({ kind, items: batch.map(i => remote.items[i]) });
  for (const batch of plan.push) {
    signal.throwIfAborted();
    await peer({ kind, items: batch.map(i => own.items[i]) });
  }
}
