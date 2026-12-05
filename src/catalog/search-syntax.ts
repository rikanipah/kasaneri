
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

const COMPARISON = /^(>=|<=|!=|=|<|>)(.+)$/u;
const PROP_NAMES = new Set(['ivl', 'reps', 'lapses', 'ease', 'due']);
const STATE_NAMES = new Set(['new', 'learning', 'review', 'suspended', 'buried', 'due']);

function tokenize(query: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quoted = false;
  for (const char of query.trim()) {
    if (char === '"') { quoted = !quoted; continue; }
    if (!quoted && /\s/u.test(char)) { if (current) { tokens.push(current); current = ''; } continue; }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseTerm(raw: string): SearchTerm | null {
  let text = raw;
  const negated = text.startsWith('-') && text.length > 1;
  if (negated) text = text.slice(1);
  const colon = text.indexOf(':');

  if (colon <= 0 || colon === text.length - 1) return { field: '', value: text, negated };
  const field = text.slice(0, colon).toLowerCase();
  const rest = text.slice(colon + 1);
  switch (field) {
    case 'deck':
    case 'tag':
      return { field, value: rest, negated };
    case 'is': {
      const value = rest.toLowerCase();
      if (!STATE_NAMES.has(value)) return { field: '', value: text, negated };
      return { field, value, negated };
    }
    case 'prop': {

      const match = rest.match(/^([a-z]+)(>=|<=|!=|=|<|>)(.+)$/u);
      if (!match) return { field: '', value: text, negated };
      const key = match[1].toLowerCase();
      if (!PROP_NAMES.has(key)) return { field: '', value: text, negated };
      return { field, key, op: match[2] as SearchComparison, value: match[3], negated };
    }
    case 'review': {

      const match = rest.match(COMPARISON);
      if (match) return { field, op: match[1] as SearchComparison, value: match[2], negated };
      return { field, op: '<=', value: rest, negated };
    }
    case 'rated':
    case 'added':
    case 'edited': {

      if (COMPARISON.test(rest)) return { field: '', value: text, negated };
      return { field, value: rest, negated };
    }
    default:

      return { field: '', value: text, negated };
  }
}

export function parseSearch(query: string): ParsedSearch {
  const terms: SearchTerm[] = [];
  for (const token of tokenize(query)) {
    const lower = token.toLowerCase();
    if (lower === 'and') continue;
    if (lower === 'or') { terms.push({ field: '', value: '__OR__', negated: false }); continue; }
    const term = parseTerm(token);
    if (!term) { return { terms, error: `无法解析：${token}` }; }

    if (term.op && term.field !== 'tag' && term.field !== 'deck' && term.field !== 'is' && term.field !== '') {
      if (!Number.isFinite(Number(term.value))) return { terms, error: `需要数字：${token}` };
    }
    if (term.field === 'rated' && !/^\d+(?::[1-4])?$/u.test(term.value)) return { terms, error: `需要数字：${token}` };
    if ((term.field === 'added' || term.field === 'edited') && !/^\d+$/u.test(term.value)) return { terms, error: `需要数字：${token}` };
    terms.push(term);
  }
  return { terms };
}
