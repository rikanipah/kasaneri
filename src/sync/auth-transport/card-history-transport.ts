/** 对端按需读取单卡当前学习历史：复用现有 cardInfo，只对外返回 history/total 分页。 */
import { t } from '../../core/i18n';
import type { CardInfoHistoryRow } from '../../core/model';

export const CARD_HISTORY_PATH = '/sync/content/card-history';

export type CardHistoryRequest = { id: string; category: 'review' | 'todo'; offset: number };
export type CardHistoryPage = { history: CardInfoHistoryRow[]; total: number };

/** 对端请求只允许指定单卡编号、待办/复习分类与非负分页偏移。 */
export function cardHistoryRequest(payload: unknown): CardHistoryRequest | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const { id, category, offset } = payload as { id?: unknown; category?: unknown; offset?: unknown };
  if (typeof id !== 'string' || !id || id.length > 200) return null;
  if (category !== 'review' && category !== 'todo') return null;
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) return null;
  return { id, category, offset };
}

/** 仅保留 history 与 total，不透传 cardInfo 的其余字段。 */
export function projectCardHistoryPage(page: unknown): CardHistoryPage {
  const value =
    page && typeof page === 'object' && !Array.isArray(page) ? (page as { history?: unknown; total?: unknown }) : null;
  if (!value || !Array.isArray(value.history)) throw Error(t('卡片历史数据无效。'));
  const total = typeof value.total === 'number' ? value.total : Number(value.total);
  if (!Number.isSafeInteger(total) || total < 0) throw Error(t('卡片历史数据无效。'));
  return { history: value.history as CardInfoHistoryRow[], total };
}

/** 服务端只读处理：校验请求后调用本库现有 cardInfo，返回当前历史的一页。 */
export async function readCardHistoryRequest(
  payload: unknown,
  call: <T = unknown>(action: string, payload?: unknown) => Promise<T>,
): Promise<CardHistoryPage | null> {
  const request = cardHistoryRequest(payload);
  if (!request) return null;
  return projectCardHistoryPage(await call('cardInfo', request));
}

/** 校验对端返回的分页；拒绝结构异常的数据，避免把不可信内容直接交给渲染层。 */
export function readCardHistoryPage(raw: unknown): CardHistoryPage {
  const value =
    raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as { history?: unknown; total?: unknown }) : null;
  if (!value || !Array.isArray(value.history) || value.history.length > 1000) {
    throw Error(t('对端返回的学习历史数据无效。'));
  }
  if (typeof value.total !== 'number' || !Number.isSafeInteger(value.total) || value.total < 0) {
    throw Error(t('对端返回的学习历史数据无效。'));
  }
  for (const row of value.history) {
    if (
      !row ||
      typeof row !== 'object' ||
      Array.isArray(row) ||
      typeof (row as { id?: unknown }).id !== 'string' ||
      !(row as { id: string }).id ||
      typeof (row as { at?: unknown }).at !== 'number' ||
      !Number.isFinite((row as { at: number }).at)
    ) {
      throw Error(t('对端返回的学习历史数据无效。'));
    }
  }
  return { history: value.history as CardInfoHistoryRow[], total: value.total };
}
