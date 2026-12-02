import MarkdownIt from 'markdown-it';
import type {InlineParser} from '@lezer/markdown';
import katex from 'katex';
import 'katex/contrib/mhchem';

export function renderFormula(formula: string, displayMode: boolean): string {
  return katex.renderToString(formula, { displayMode, throwOnError: false, strict: false });
}

export function formulaMatches(text:string):Iterable<RegExpMatchArray>{
  return text.matchAll(/\\\[[\s\S]+?\\\]|\\\([^\n]+?\\\)|(?<!\\)\$\$[\s\S]+?\$\$|(?<!\\)\$(?!\$)(?:\\[^\n]|[^\\\n$])+?\$/g);
}

export const fileLink = /^file:\/\//i;
const inlineMath = /\\\([^\n]+?\\\)|\$(?!\$)(?:\\[^\n]|[^\\\n$])+?\$/y;

const adjacentStyles = [
  ['**','StrongEmphasis','EmphasisMark'], ['__','StrongEmphasis','EmphasisMark'],
  ['*','Emphasis','EmphasisMark'], ['_','Emphasis','EmphasisMark'],
  ['~~','Strikethrough','StrikethroughMark'], ['==','Highlight','HighlightMark'],
].map(([fence,node,mark])=>{
  const symbol=fence[0],token='\\'+symbol,delimiter=token.repeat(fence.length);
  const body='[^'+token+'\\\\\\n]+?';
  return {symbol,fence,node,mark,pattern:new RegExp(delimiter+body+'(?:'+delimiter.repeat(2)+body+')+'+delimiter+'(?!'+token+')','y')};
});

export const adjacentMarkup:InlineParser={
  name:'AdjacentMarkup',before:'Emphasis',
  parse(cx,next,at){
    const symbol=String.fromCharCode(next),offset=at-cx.offset;
    if(cx.char(at-1)===next)return -1;
    for(const {symbol:start,fence,node,mark,pattern} of adjacentStyles){
      if(start!==symbol)continue;
      pattern.lastIndex=offset;
      const match=pattern.exec(cx.text);
      if(!match)continue;
      const width=fence.length;
      const bodies=match[0].slice(width,-width).split(fence+fence);
      if(bodies.some(body=>!body.trim()||body!==body.trim()))continue;
      let from=at;
      for(const body of bodies){
        const start=from+width,end=start+body.length,to=end+width;
        cx.addElement(cx.elt(node,from,to,[
          cx.elt(mark,from,start),...cx.parser.parseInline(body,start),cx.elt(mark,end,to),
        ]));
        from=to;
      }
      return from;
    }
    return -1;
  },
};

export const renderer = new MarkdownIt({ html: true, linkify: true, breaks: true }).disable('code');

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
  const formula=tokens[index].content;
  return '<span data-math-source="'+renderer.utils.escapeHtml(formula)+'">'+renderFormula(formula,false)+'</span>';
};
const validateWebLink = renderer.validateLink.bind(renderer);
renderer.validateLink = url => validateWebLink(url) || fileLink.test(url);
renderer.renderer.rules.link_open = (tokens, index, options, _env, output) => {
  const href = tokens[index].attrGet('href');
  if (typeof href === 'string' && fileLink.test(href)) tokens[index].attrSet('data-file-link', href);
  return output.renderToken(tokens, index, options);
};
