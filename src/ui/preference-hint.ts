/** 为设置页及各功能分区创建纯文本提示段落。 */
export function preferenceHint(text: string): HTMLParagraphElement {
  const paragraph = document.createElement('p');
  paragraph.className = 'preference-hint';
  paragraph.textContent = text;
  return paragraph;
}
