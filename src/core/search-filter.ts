import type { NodeKind } from './model';
import { callRustDomain } from './rust-core';

/**
 * 搜索筛选板块：搜索框开头的过滤前缀解析与 LIKE 转义由共享 Rust 核心 kn-domain 统一实现。
 * 前缀（大小写通用）：`@Z` 主题、`@J` 检测、`@T` 提取、`@B 标签`。
 */
const RESERVED_TAGS = new Set(['hold', 'buried', 'leech', 'later']);

export interface CardSearchQuery {
  kinds: NodeKind[] | null;

  tag: string | null;

  text: string;
}

export function parseCardSearch(query: string): CardSearchQuery {
  return callRustDomain<CardSearchQuery>('parseCardSearch', { query });
}

export function escapeLikeText(value: string): string {
  return callRustDomain<string>('escapeLikeText', { value });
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
