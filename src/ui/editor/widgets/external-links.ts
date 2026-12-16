/** 外部链接工具：URL 校验、链接装饰与表格挂起状态。 */
import type { Asset } from '../../../core/model';

/** 校验并规范化外部 URL（http/https/file 协议）。 */
export function externalUrl(value: string): string | null {
  if (!/^(?:https?|file):\/\//i.test(value)) return null;
  try {
    return new URL(value).href;
  } catch {
    return null;
  }
}

/** 外部链接装饰：去除 href、改用 data-editor-link 并追加 ↗ 标记。 */
export function decorateExternalLink(link: HTMLAnchorElement, url: string): void {
  const original = link.getAttribute('href');
  if (original) link.dataset.originalHref = original;
  link.removeAttribute('href');
  if (!link.title) link.title = url;
  link.dataset.editorLink = url;
  const marker = document.createElement('span');
  marker.className = 'external-link-mark';
  marker.contentEditable = 'false';
  marker.textContent = '↗';
  marker.setAttribute('aria-hidden', 'true');
  link.append(marker);
}

/** 装饰容器内所有可识别的外部链接。 */
export function decorateLinksIn(root: ParentNode): void {
  for (const link of root.querySelectorAll('a')) {
    const url = externalUrl(link.dataset.fileLink || link.getAttribute('href') || '');
    if (url) decorateExternalLink(link, url);
  }
}

/** 大表格分块渲染的挂起状态（flush/cancel）。 */
export const pendingTables = new WeakMap<HTMLElement, { flush: () => void; cancel: () => void }>();

/** 立即刷新挂起的大表格分块渲染。 */
export function flushPendingTableRows(wrapper: HTMLElement): void {
  pendingTables.get(wrapper)?.flush();
}

/** 外部图片本地化导入的进行中 Promise 缓存。 */
export const localizedExternalImages = new Map<string, Promise<Asset | null>>();
