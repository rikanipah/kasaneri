/** 渲染后单元格 DOM → Markdown 源码文本的序列化与回读。 */

/** 递归序列化单元格 DOM 节点为 Markdown 语法文本。 */
export function cellSource(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE)
    return (node.textContent ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/\r\n?|\n/g, '<br>')
      .replace(/([\\*_\[\]~])/g, '\\$1');
  if (!(node instanceof Element)) return '';
  if (node.matches('.md-table-column-grip')) return '';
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
  if (node.matches('strong,b')) return text ? '**' + text + '**' : '';
  if (node.matches('em,i')) return text ? '*' + text + '*' : '';
  if (node.matches('s,del,strike')) return text ? '~~' + text + '~~' : '';
  if (node.matches('a')) {
    const href = node.getAttribute('data-file-link') ?? node.getAttribute('href');
    if (href)
      return (
        '[' +
        text +
        '](<' +
        href.replace(/>/g, '%3E') +
        '>' +
        (node.getAttribute('title') ? ' ' + JSON.stringify(node.getAttribute('title')) : '') +
        ')'
      );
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
