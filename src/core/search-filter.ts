import type { NodeKind } from './model';
import { tagFromLabel } from './tags';

/**
 * 搜索筛选板块：搜索框开头的过滤前缀怎么解析、怎么变成 SQL 条件。
 * 改前缀（加一个字母、换字母、改匹配方式）只改这个文件，四个搜索入口一起生效。
 *
 * 前缀（大小写通用）：`@Z` 主题、`@J` 检测、`@T` 提取、`@B 标签`。
 * 只认开头的连续前缀，例如 `@J 质量分数`；`@J质量分数` 也行，但 `@Jane` 不算（后面紧跟英文字母）。
 */
const PREFIX_KINDS: Record<string, NodeKind> = { z: 'topic', j: 'cloze', t: 'material' };
const RESERVED_TAGS = new Set(['hold', 'buried', 'leech', 'later']);

export interface CardSearchQuery {
  kinds: NodeKind[] | null;

  tag: string | null;

  text: string;
}

export function parseCardSearch(query: string): CardSearchQuery {
  let text = query.trim();
  const kinds: NodeKind[] = [];
  let tag: string | null = null;
  for (;;) {
    const match = /^@([zjbt])(?![a-z0-9])/i.exec(text);
    if (!match) break;
    const letter = match[1].toLowerCase();
    text = text.slice(match[0].length).trim();
    if (letter === 'b') {
      // 英文界面的留存标签由两个单词组成。
      const [first, ...rest] = text.replace(/^on\s+hold(?=\s|$)/iu, 'hold').split(/\s+/u);
      const value = tagFromLabel(first);
      tag = typeof value === 'string' ? value : first;
      text = rest.join(' ');
      continue;
    }
    const kind = PREFIX_KINDS[letter];
    if (!kinds.includes(kind)) kinds.push(kind);
  }
  return { kinds: kinds.length ? kinds : null, tag, text };
}

export function escapeLikeText(value: string): string {
  return value.replace(/[\\%_]/gu, '\\$&');
}

export function tagPattern(tag: string | null): string | null {
  if (tag === null) return null;
  if (!tag) return '%';
  return '%' + escapeLikeText(tag) + '%';
}

export interface SearchClauses {
  clauses: string[];
  args: Array<string | number | null>;
}

export function prefixClauses(parsed: CardSearchQuery, alias: string): SearchClauses {
  const clauses: string[] = [],
    args: Array<string | number | null> = [];
  if (parsed.kinds) {
    clauses.push(`${alias}.kind IN (${parsed.kinds.map(() => '?').join(',')})`);
    args.push(...parsed.kinds);
  }
  const reserved = parsed.tag?.toLowerCase();
  if (reserved && RESERVED_TAGS.has(reserved)) {
    // 系统状态只认规范值，避免 threshold 等普通标签误命中 hold。
    clauses.push(`EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=${alias}.id AND tg.tag=?)`);
    args.push(reserved);
  } else if (parsed.tag !== null) {
    clauses.push(`EXISTS(SELECT 1 FROM node_tags tg WHERE tg.node_id=${alias}.id AND tg.tag LIKE ? ESCAPE '\\')`);
    args.push(tagPattern(parsed.tag));
  }
  return { clauses, args };
}
