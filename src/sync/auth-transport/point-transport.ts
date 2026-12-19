/** 阅读点仅通过已认证的正文同步通道交换。逐页校验、提交，重连时通过事件摘要重放去重。 */
import type { pullContentVersions } from './content-transport';
import { t } from '../../core/i18n';

export const POINTS_PATH = '/sync/content/points';
export const POINTS_PUSH_PATH = POINTS_PATH + '/push';
export const POINTS_PAGE_BYTES = 1280 * 1024;

export function validPointCursor(id: unknown): id is string {
  return typeof id === 'string' && /^[A-Za-z0-9:._-]{1,128}$/.test(id);
}

// 对端只提交事件。编辑中的卡片由接收端保护，不能接受对端给出的保护名单。
function pointPushPage(items: unknown) {
  if (!Array.isArray(items) || !items.length || items.length > 64) return null;
  let last = '';
  for (const item of items) {
    if (
      !validPointCursor(item?.id) ||
      item.id <= last ||
      !Array.isArray(item.events) ||
      !item.events.length ||
      item.events.length > 2048
    )
      return null;
    last = item.id;
  }
  return Buffer.byteLength(JSON.stringify({ items })) <= POINTS_PAGE_BYTES ? { items } : null;
}

export function pointRequest(path: string, body: { after?: unknown; items?: unknown }) {
  if (path === POINTS_PATH) {
    const { after } = body;
    return after === null || validPointCursor(after) ? { action: 'syncPointsExport', input: { after } } : null;
  }
  const input = path === POINTS_PUSH_PATH && pointPushPage(body.items);
  return input ? { action: 'syncPointsReceive', input } : null;
}

type Receipt = { applied: number; deferred: number; conflicts: number };
type Page = { items: Array<{ id: string; events: unknown[] }>; next: string | null };

export async function pullReadingPoints(
  post: (path: string, payload: unknown) => Promise<Page>,
  call: <T>(action: string, payload: unknown) => Promise<T>,
  signal: AbortSignal,
) {
  const totals = { applied: 0, deferred: 0, conflicts: 0 };
  let after: string | null = null;
  const invalid = () => Error(t('阅读点数据或版本无效，已保留原值。'));
  do {
    signal.throwIfAborted();
    const page: Page = await post(POINTS_PATH, { after });
    signal.throwIfAborted();
    if (
      !Array.isArray(page?.items) ||
      page.items.length > 64 ||
      Buffer.byteLength(JSON.stringify(page)) > POINTS_PAGE_BYTES
    )
      throw invalid();
    let previous: string | null = after;
    for (const item of page.items) {
      if (
        !validPointCursor(item?.id) ||
        !Array.isArray(item.events) ||
        (previous !== null && Buffer.compare(Buffer.from(previous), Buffer.from(item.id)) >= 0)
      )
        throw invalid();
      previous = item.id;
    }
    if (page.next !== null && (!page.items.length || page.next !== previous)) throw invalid();
    if (page.items.length) {
      const report = await call<Receipt>('syncPointsReceive', { items: page.items });
      totals.applied += report.applied;
      totals.conflicts += report.conflicts;
      totals.deferred += report.deferred;
    }
    after = page.next;
  } while (after !== null);
  return totals;
}

export async function syncReadingPoints(
  post: Parameters<typeof pullReadingPoints>[0],
  call: Parameters<typeof pullReadingPoints>[1],
  signal: AbortSignal,
  content: Awaited<ReturnType<typeof pullContentVersions>>,
) {
  const points = await pullReadingPoints(post, call, signal);
  if (points.deferred && (content.pending || content.conflicts)) {
    signal.throwIfAborted();
    const retry = await call<typeof content>('syncContentApply', {});
    content.applied += retry.applied;
    content.merged += retry.merged;
    content.conflicts = retry.conflicts;
    content.pending = retry.pending;
    content.waiting = retry.waiting ?? [];
  }
  return points.applied || points.conflicts || points.deferred
    ? t(' · 阅读点接收时写入 {0} / 冲突 {1} / 暂缓 {2}', points.applied, points.conflicts, points.deferred)
    : '';
}
