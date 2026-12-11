/** 解析卡片文本分隔、来源锚点及默认标题。 */
import { t } from './i18n';
import type { Anchor } from './model';

export const CARD_START = '<!-- irtree-card -->\n';
export const CARD_DIVIDER = '\n\n<!-- irtree-answer -->\n';

export function titleFrom(text: string, limit = 40): string {
  return Array.from(text.replace(/\s+/gu, ' ').trim()).slice(0, limit).join('') || t('未命名');
}

/** 按 `名称` → `名称(2)` → `名称(3)` 顺延生成不重复的卡片标题。 */
export function nextUniqueTitle(base: string, isTaken: (candidate: string) => boolean): string {
  if (!isTaken(base)) return base;
  let index = 2;
  while (isTaken(`${base}(${index})`)) index += 1;
  return `${base}(${index})`;
}

/** 在批量导入或合并时按 `名称` → `名称(2)` → `名称(3)` 分配不重复标题。 */
export function createTitleAllocator(existing: Iterable<string>): (base: string) => string {
  const used = new Set(existing);
  return base => {
    const resolved = nextUniqueTitle(base, candidate => used.has(candidate));
    used.add(resolved);
    return resolved;
  };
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
