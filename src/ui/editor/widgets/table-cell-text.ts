/** 渲染后单元格 DOM → Markdown 源码文本的序列化与回读。 */

/** 保留外部文本中的字面标记和空格，避免二次解释为公式和代码。 */
export function literalCellText(text: string) {
  return text
    .replace(/\x60/g, '&#96;')
    .replace(/\$/g, '&#36;')
    .replace(/^ +| +$| {2,}/g, spaces => '&nbsp;'.repeat(spaces.length));
}

/** 递归序列化单元格 DOM 节点为 Markdown 语法文本。 */
export function cellSource(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE)
    return (node.textContent ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/\r\n?|\n/g, '<br>')
      .replace(/([\\*_\[\]~])/g, '\\$1');
  if (!(node instanceof Element)) return '';
  if (node.matches('.md-table-column-grip,.external-link-mark')) return '';
  if (node.hasAttribute('data-cell-formula-source')) return node.textContent ?? '';
  const formula = node.getAttribute('data-math-source');
  if (formula !== null) return '$' + formula + '$';
  if (node.matches('br')) return '<br>';
  if (node.matches('code')) {
    const text = node.textContent ?? '';
    const fence = String.fromCharCode(96).repeat(1 + Math.max(0, ...(text.match(/`+/g) ?? []).map(run => run.length)));
    const pad = text.startsWith(String.fromCharCode(96)) || text.endsWith(String.fromCharCode(96)) ? ' ' : '';
    return text ? fence + pad + text + pad + fence : '';
  }
  const text = Array.from(node.childNodes, cellSource).join('');
  if (node.matches('span[data-excel-text]')) return literalCellText(text.replace(/\u00a0/g, ' '));
  if (node.matches('strong,b')) return text ? '**' + text + '**' : '';
  if (node.matches('em,i')) return text ? '*' + text + '*' : '';
  if (node.matches('s,del,strike')) return text ? '~~' + text + '~~' : '';
  if (node.matches('u,sup,sub,mark')) {
    const name = node.tagName.toLowerCase();
    return text ? '<' + name + '>' + text + '</' + name + '>' : '';
  }
  if (node instanceof HTMLElement && node.matches('span,font')) {
    const color = node.style.color || node.getAttribute('color') || '';
    const hex =
      color === 'rgb(207, 66, 73)' || color === '#cf4249'
        ? '#cf4249'
        : color === 'rgb(57, 123, 213)' || color === '#397bd5'
          ? '#397bd5'
          : '';
    let result = hex ? '<span style="color:' + hex + '">' + text + '</span>' : text;
    if (node.style.backgroundColor === 'rgb(255, 241, 168)') result = '<mark>' + result + '</mark>';
    if (result !== text) return result;
  }
  if (node.matches('a')) {
    const decorated = node.getAttribute('data-editor-link');
    const href =
      node.getAttribute('data-file-link') ??
      node.getAttribute('data-original-href') ??
      node.getAttribute('href') ??
      decorated;
    const title = node.getAttribute('title');
    if (href) {
      const url = href.replace(/[<>\s|]/g, part => encodeURIComponent(part)).replace(/[()]/g, '\\$&');
      return '[' + text + '](' + url + (title && title !== decorated ? ' ' + JSON.stringify(title) : '') + ')';
    }
  }
  if (node.matches('div,p')) return '<br>' + text;
  if (node.matches('span') && !node.attributes.length) return text;
  return node.outerHTML;
}

/** 读取单元格当前文本：合并换行、还原转义并修剪。 */
export function readCell(cell: HTMLTableCellElement): string {
  return Array.from(cell.childNodes, cellSource)
    .join('')
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\u00a0/g, ' ')
    .trim()
    .replace(/\\*\|/g, part => (part.length % 2 === 1 ? '\\' + part : part));
}
