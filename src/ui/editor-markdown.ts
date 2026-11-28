import MarkdownIt from 'markdown-it';
import katex from 'katex';
import 'katex/contrib/mhchem';

export function renderFormula(formula: string, displayMode: boolean): string {
  return katex.renderToString(formula, { displayMode, throwOnError: false, strict: false });
}

export const fileLink = /^file:\/\//i;
const inlineMath = /\\\([^\n]+?\\\)|\$(?!\$)[^\n$]+?\$(?!\$)/y;

export const renderer = new MarkdownIt({ html: true, linkify: true, breaks: true }).disable('code');

renderer.inline.ruler.before('escape', 'kasaneri_math', (state, silent) => {
  const from = state.pos;
  if (state.src[from] === '$' && state.src[from - 1] === '$') return false;
  inlineMath.lastIndex = from;
  const match = inlineMath.exec(state.src);
  if (!match || inlineMath.lastIndex > state.posMax) return false;
  const fence = match[0][0] === '$' ? 1 : 2;
  if (!silent) state.push('kasaneri_math', '', 0).content = match[0].slice(fence, -fence);
  state.pos = inlineMath.lastIndex;
  return true;
});
renderer.renderer.rules.kasaneri_math = (tokens, index) => renderFormula(tokens[index].content, false);
const validateWebLink = renderer.validateLink.bind(renderer);
renderer.validateLink = url => validateWebLink(url) || fileLink.test(url);
renderer.renderer.rules.link_open = (tokens, index, options, _env, output) => {
  const href = tokens[index].attrGet('href');
  if (typeof href === 'string' && fileLink.test(href)) tokens[index].attrSet('data-file-link', href);
  return output.renderToken(tokens, index, options);
};
