/** 同一桌面进程的全部窗口和后台库共用发行类别。类别过滤不能替代签名和共享授权。 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { t } from '../../core/i18n';

export type AppCategory = 'test' | 'formal';
export const CATEGORY_HEADER = 'x-kasaneri-category';
let category: AppCategory | undefined;

export function configureSyncCategory(value: AppCategory) {
  if (category && category !== value) throw Error(t('无效请求。'));
  category = value;
}

export const syncCategory = () => category;
export const defaultSyncPort = () => (category === 'test' ? 38643 : 38641);
export const categoryError = () =>
  Object.assign(Error(t('测试版与正式版不能配对或同步，请确认两端为同类应用并已更新。')), { status: 421 });

/** 先检查类别，再选择资料库、读取请求体或处理配对。 */
export function acceptCategory(req: IncomingMessage, res: ServerResponse, category?: AppCategory): boolean {
  if (category) res.setHeader(CATEGORY_HEADER, category);
  if (req.headers[CATEGORY_HEADER] !== category) {
    res.writeHead(421, { connection: 'close' }).end();
    return false;
  }
  if (req.method === 'OPTIONS' && req.url === '/sync/category') {
    res.writeHead(204).end();
    return false;
  }
  return true;
}
