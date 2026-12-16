/** 只识别项目支持的行内标记。正文装饰与普通表和增强表共用这一组样式。 */
import type { EditorState } from '@codemirror/state';

export const inlineStyles = [
  { open: '<u>', close: '</u>', className: 'md-under' },
  { open: '<sup>', close: '</sup>', className: 'md-sup' },
  { open: '<sub>', close: '</sub>', className: 'md-sub' },
  { open: '<span style="color:#cf4249">', close: '</span>', className: 'md-red' },
  { open: '<span style="color:#397bd5">', close: '</span>', className: 'md-blue' },
  { open: '<mark>', close: '</mark>', className: 'md-text-mark' },
];
const tags = new Set(['<br>', ...inlineStyles.flatMap(s => [s.open, s.close])]);
export function escapeUnknownTags(text: string) {
  return text.replace(/<[^<>\n]*>|</g, token => (tags.has(token) ? token : '&lt;' + token.slice(1)));
}

/** 显示和清除使用同一套同行配对规则。带未知属性的同名标签只占位，保留其原文。 */
export function inlineStyleMatcher(state: EditorState) {
  const stack: { from: number; to: number; close: string; className: string }[] = [];
  let lineEnd = -1;
  return ({ from, to }: { from: number; to: number }) => {
    if (from > lineEnd) {
      stack.length = 0;
      lineEnd = state.doc.lineAt(from).to;
    }
    if (to > lineEnd) return;
    const tag = state.sliceDoc(from, to);
    const style = inlineStyles.find(item => item.open === tag);
    if (style) {
      stack.push({ from, to, close: style.close, className: style.className });
      return;
    }
    if (!stack.length) return;
    const nested = /^<(span|u|sup|sub|mark)(?:\s|>)/i.exec(tag);
    if (nested && !tag.endsWith('/>')) {
      stack.push({ from, to, close: '</' + nested[1].toLowerCase() + '>', className: '' });
      return;
    }
    if (stack.at(-1)?.close !== tag.toLowerCase()) return;
    const open = stack.pop()!;
    if (open.className && open.close === tag && open.to < from) return open;
  };
}
