import MarkdownIt from 'markdown-it';
import type { DelimiterType, InlineParser, MarkdownConfig } from '@lezer/markdown';
import katex from 'katex';
// 加载 KaTeX mhchem 扩展，支持化学式 \ce{} 与单位 \pu{}（副作用导入即注册）
import 'katex/contrib/mhchem';

const formulaCache = new Map<string, string>();
const FORMULA_CACHE_LIMIT = 4096;

export function renderFormula(formula: string, displayMode: boolean): string {
  const key = (displayMode ? '1:' : '0:') + formula;
  const cached = formulaCache.get(key);
  if (cached !== undefined) {
    formulaCache.delete(key);
    formulaCache.set(key, cached);
    return cached;
  }
  const html = katex.renderToString(formula, { displayMode, throwOnError: false, strict: false });
  if (formulaCache.size >= FORMULA_CACHE_LIMIT) {
    const oldest = formulaCache.keys().next().value;
    if (oldest !== undefined) formulaCache.delete(oldest);
  }
  formulaCache.set(key, html);
  return html;
}

export function formulaMatches(text: string): Iterable<RegExpMatchArray> {
  return text.matchAll(
    /\\\[[\s\S]+?\\\]|\\\([^\n]+?\\\)|(?<!\\)\$\$[\s\S]+?\$\$|(?<!\\)\$(?!\$)(?:\\[^\n]|[^\\\n$])+?\$/g,
  );
}

export const fileLink = /^file:\/\//i;
const inlineMath = /\\\([^\n]+?\\\)|\$(?!\$)(?:\\[^\n]|[^\\\n$])+?\$/y;
const inlineMathNode = /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([^\n]+?\\\)|\$(?!\$)(?:\\[^\n]|[^\\\n$])+?\$/y;

const relaxedStrongStar: DelimiterType = { resolve: 'StrongEmphasis', mark: 'EmphasisMark' };
const relaxedEmStar: DelimiterType = { resolve: 'Emphasis', mark: 'EmphasisMark' };

function isEscapedAt(cx: { char(pos: number): number }, at: number): boolean {
  let slashes = 0;
  for (let pos = at - 1; cx.char(pos) === 92; pos -= 1) slashes += 1;
  return slashes % 2 === 1;
}

export const latexMarkdownExtension: MarkdownConfig = {
  defineNodes: ['InlineMath', 'BlockMath'],
  parseBlock: [
    {
      name: 'BlockMath',
      before: 'FencedCode',
      parse(cx, line) {
        const rest = line.text.slice(line.pos);
        const fence = rest.startsWith('$$') ? '$$' : rest.startsWith('\\[') ? '\\[' : '';
        if (!fence) return false;
        const closeFence = fence === '$$' ? '$$' : '\\]';
        const start = cx.lineStart + line.pos;
        const sameLineClose = rest.indexOf(closeFence, fence.length);
        if (sameLineClose >= fence.length) {
          const after = rest.slice(sameLineClose + closeFence.length);
          if (after.trim()) return false;
          const end = start + sameLineClose + closeFence.length;
          cx.addElement(cx.elt('BlockMath', start, end));
          cx.nextLine();
          return true;
        }
        let end = cx.lineStart + line.text.length;
        let closed = false;
        while (cx.nextLine()) {
          const closeIndex = line.text.indexOf(closeFence, line.pos);
          end = cx.lineStart + line.text.length;
          if (closeIndex >= 0) {
            end = cx.lineStart + closeIndex + closeFence.length;
            cx.nextLine();
            closed = true;
            break;
          }
        }
        cx.addElement(cx.elt('BlockMath', start, end));
        return closed || true;
      },
    },
  ],
  parseInline: [
    {
      name: 'InlineMath',
      before: 'Escape',
      parse(cx, next, at) {
        if (next !== 36 && next !== 92) return -1;
        if (isEscapedAt(cx, at)) return -1;
        inlineMathNode.lastIndex = at - cx.offset;
        const match = inlineMathNode.exec(cx.text);
        if (!match) return -1;
        const to = at + match[0].length;
        return cx.addElement(cx.elt('InlineMath', at, to));
      },
    },
    {
      name: 'RelaxedAsteriskEmphasis',
      before: 'Emphasis',
      parse(cx, next, at) {
        if (next !== 42 || cx.char(at - 1) === 42) return -1;
        let count = 1;
        while (cx.char(at + count) === 42) count += 1;
        if (count > 2) return -1;
        const before = at > cx.offset ? cx.slice(at - 1, at) : '';
        const after = at + count < cx.end ? cx.slice(at + count, at + count + 1) : '';
        const open = Boolean(after) && !/\s/.test(after);
        const close = Boolean(before) && !/\s/.test(before);
        return cx.addDelimiter(count === 2 ? relaxedStrongStar : relaxedEmStar, at, at + count, open, close);
      },
    },
  ],
};

const adjacentStyles = [
  ['**', 'StrongEmphasis', 'EmphasisMark'],
  ['__', 'StrongEmphasis', 'EmphasisMark'],
  ['*', 'Emphasis', 'EmphasisMark'],
  ['_', 'Emphasis', 'EmphasisMark'],
  ['~~', 'Strikethrough', 'StrikethroughMark'],
  ['==', 'Highlight', 'HighlightMark'],
].map(([fence, node, mark]) => {
  const symbol = fence[0],
    token = '\\' + symbol,
    delimiter = token.repeat(fence.length);
  const body = '[^' + token + '\\\\\\n]+?';
  return {
    symbol,
    fence,
    node,
    mark,
    pattern: new RegExp(
      delimiter + body + '(?:' + delimiter.repeat(2) + body + ')+' + delimiter + '(?!' + token + ')',
      'y',
    ),
  };
});

export const adjacentMarkup: InlineParser = {
  name: 'AdjacentMarkup',
  before: 'Emphasis',
  parse(cx, next, at) {
    const symbol = String.fromCharCode(next),
      offset = at - cx.offset;
    if (cx.char(at - 1) === next) return -1;
    for (const { symbol: start, fence, node, mark, pattern } of adjacentStyles) {
      if (start !== symbol) continue;
      pattern.lastIndex = offset;
      const match = pattern.exec(cx.text);
      if (!match) continue;
      const width = fence.length;
      const bodies = match[0].slice(width, -width).split(fence + fence);
      if (bodies.some(body => !body.trim() || body !== body.trim())) continue;
      let from = at;
      for (const body of bodies) {
        const start = from + width,
          end = start + body.length,
          to = end + width;
        cx.addElement(
          cx.elt(node, from, to, [
            cx.elt(mark, from, start),
            ...cx.parser.parseInline(body, start),
            cx.elt(mark, end, to),
          ]),
        );
        from = to;
      }
      return from;
    }
    return -1;
  },
};

export const renderer = new MarkdownIt({ html: true, linkify: true, breaks: true }).disable('code');

renderer.inline.ruler.before('emphasis', 'kasaneri_math_strong', (state, silent) => {
  const start = state.pos;
  if (state.src.charCodeAt(start) !== 0x2a || state.src.charCodeAt(start + 1) !== 0x2a) return false;
  if (state.src.charCodeAt(start + 2) === 0x2a || (start > 0 && state.src.charCodeAt(start - 1) === 0x2a)) return false;
  const afterOpen = state.src[start + 2];
  if (!afterOpen || /\s/.test(afterOpen)) return false;
  let pos = start + 2;
  let hasMath = false;
  let closePos = -1;
  while (pos < state.posMax - 1) {
    inlineMath.lastIndex = pos;
    const mathHit = inlineMath.exec(state.src);
    if (mathHit && inlineMath.lastIndex <= state.posMax) {
      hasMath = true;
      pos = inlineMath.lastIndex;
      continue;
    }
    if (state.src.charCodeAt(pos) === 0x5c) {
      pos += 2;
      continue;
    }
    if (
      state.src.charCodeAt(pos) === 0x2a &&
      state.src.charCodeAt(pos + 1) === 0x2a &&
      state.src.charCodeAt(pos + 2) !== 0x2a &&
      state.src.charCodeAt(pos - 1) !== 0x2a
    ) {
      const beforeClose = state.src[pos - 1];
      if (beforeClose && !/\s/.test(beforeClose)) {
        closePos = pos;
        break;
      }
    }
    pos += 1;
  }
  if (closePos < 0 || !hasMath) return false;
  if (!silent) {
    state.push('strong_open', 'strong', 1).markup = '**';
    const savedPos = state.pos;
    const savedMax = state.posMax;
    state.pos = start + 2;
    state.posMax = closePos;
    state.md.inline.tokenize(state);
    state.pos = savedPos;
    state.posMax = savedMax;
    state.push('strong_close', 'strong', -1).markup = '**';
  }
  state.pos = closePos + 2;
  return true;
});
renderer.inline.ruler.before('escape', 'kasaneri_math', (state, silent) => {
  const from = state.pos;
  inlineMath.lastIndex = from;
  const match = inlineMath.exec(state.src);
  if (!match || inlineMath.lastIndex > state.posMax) return false;
  const fence = match[0][0] === '$' ? 1 : 2;
  if (!silent) state.push('kasaneri_math', '', 0).content = match[0].slice(fence, -fence);
  state.pos = inlineMath.lastIndex;
  return true;
});
renderer.renderer.rules.kasaneri_math = (tokens, index) => {
  const formula = tokens[index].content;
  return (
    '<span data-math-source="' + renderer.utils.escapeHtml(formula) + '">' + renderFormula(formula, false) + '</span>'
  );
};
const validateWebLink = renderer.validateLink.bind(renderer);
renderer.validateLink = url => validateWebLink(url) || fileLink.test(url);
renderer.renderer.rules.link_open = (tokens, index, options, _env, output) => {
  const href = tokens[index].attrGet('href');

  if (typeof href === 'string' && fileLink.test(href)) tokens[index].attrSet('data-file-link', href);
  return output.renderToken(tokens, index, options);
};
