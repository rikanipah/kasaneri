/** 只识别项目支持的行内标记。正文装饰与普通表和增强表共用这一组样式。 */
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
