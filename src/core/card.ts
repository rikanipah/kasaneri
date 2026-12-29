/** 解析卡片文本分隔、来源锚点及默认标题。 */
import { t } from './i18n';
import type { Anchor } from './model';
import { callRustDomain } from './rust-core';

export const CARD_START = '<!-- irtree-card -->\n';
export const CARD_DIVIDER = '\n\n<!-- irtree-answer -->\n';

export function titleFrom(text: string, limit = 40): string {
  return (
    Array.from(
      text
        .trim()
        .split(/[\r\n]/u, 1)[0]
        .replace(/\s+/gu, ' ')
        .trim(),
    )
      .slice(0, limit)
      .join('') || t('未命名')
  );
}

/**
 * 统一重名规则（`md/对齐/00-总则与术语.md` 第 0.1 节第 10 项）：目标范围内未重名就保留名称；
 * 重名时先占用者保留原名，后操作者从 `(2)` 起取首个可用编号，已有数字后缀则从下一号继续。
 */
export function nextUniqueName(desired: string, existing: Iterable<string>): string {
  return callRustDomain<string>('uniqueName', { desired, existing: [...existing] });
}

export function cardParts(body: string): { content: string; answer: string } {
  const normalized = body.replace(/\r\n/g, '\n');
  if (normalized.startsWith(CARD_START)) {
    const boundary = normalized.indexOf(CARD_DIVIDER, CARD_START.length);
    if (boundary >= 0)
      return {
        content: normalized.slice(CARD_START.length, boundary),
        answer: normalized.slice(boundary + CARD_DIVIDER.length),
      };
  }
  const old = normalized.match(/^## 检测内容\n\n([\s\S]*?)\n\n---\n\n## 答案\n\n([\s\S]*)$/u);
  if (old) return { content: old[1], answer: old[2] };
  const matches = [...normalized.matchAll(/\{\{c1::([\s\S]+?)\}\}/gu)];
  if (matches.length === 1 && !matches[0][1].includes('{{')) {
    const match = matches[0];
    const at = match.index!;
    return { content: normalized.slice(0, at) + '[...]' + normalized.slice(at + match[0].length), answer: match[1] };
  }
  return { content: body, answer: '' };
}

export function readAnchor(value: unknown): Anchor | null {
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  const data = value as Partial<Anchor> | null;
  if (!data || typeof data.quote !== 'string' || !data.quote) return null;
  return {
    quote: data.quote,
    prefix: typeof data.prefix === 'string' ? data.prefix : '',
    suffix: typeof data.suffix === 'string' ? data.suffix : '',
    ...(Number.isSafeInteger(data.start) ? { start: data.start } : {}),
    ...(data.section === 'answer' || data.section === 'question' ? { section: data.section } : {}),
  };
}
