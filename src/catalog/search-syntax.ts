/**
 * Anki 风格搜索语法解析层（字段、否定、AND/OR；解析器由共享 Rust 核心 kn-domain 统一实现）。
 */
import { callRustDomain } from '../core/rust-core';

export type SearchComparison = '=' | '!=' | '<' | '<=' | '>' | '>=';

export interface SearchTerm {
  field: '' | 'deck' | 'tag' | 'is' | 'prop' | 'review' | 'rated' | 'added' | 'edited';

  key?: string;

  value: string;

  op?: SearchComparison;

  negated: boolean;
}

export interface ParsedSearch {
  terms: SearchTerm[];

  error?: string;
}

export function parseSearch(query: string): ParsedSearch {
  return callRustDomain<ParsedSearch>('parseSearchSimple', { query });
}
