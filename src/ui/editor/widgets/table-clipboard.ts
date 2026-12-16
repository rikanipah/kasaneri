/** 普通表格矩形选区的纯文本复制和跨格粘贴。 */
import { isolateHistory } from '@codemirror/commands';
import type { EditorView } from '@codemirror/view';
import { t } from '../../../core/i18n';
import { encodeRich } from './table-enhanced';
import { cellSource, literalCellText } from './table-cell-text';
import { tableAt, tableRows } from './table-source';

export function quoteField(value: string): string {
  return /["\t\r\n]/.test(value) ? '"' + value.replaceAll('"', '""') + '"' : value;
}

// 支持表格软件的引号、双引号转义和格内换行。末尾单个换行是记录结束符。
function parseFields(text: string, height: number, width: number): string[][] | null {
  const rows: string[][] = [];
  const input = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  let row: string[] = [],
    field = '',
    quoted = false,
    closed = false;
  for (let i = 0; i <= input.length; i++) {
    const ch = input[i];
    if (quoted) {
      if (ch === undefined) return null;
      if (ch !== '"') field += ch;
      else if (input[i + 1] === '"') {
        field += '"';
        i++;
      } else {
        quoted = false;
        closed = true;
      }
    } else if (ch === undefined || ch === '\t' || ch === '\n') {
      if (row.length >= width || rows.length >= height) return null;
      row.push(field);
      field = '';
      closed = false;
      if (ch !== '\t') {
        rows.push(row);
        row = [];
      }
    } else if (closed) return null;
    else if (ch === '"' && !field) quoted = true;
    else field += ch;
  }
  return rows;
}

const excelSource = /urn:schemas-microsoft-com:office:excel|content=["']?Excel\.Sheet\b/i;

// 格内只插入一段文字。去掉记录终止符和 TSV 外层引号，保留真实的换行、制表符和字面标记。
export function pasteCellText(data: DataTransfer | null) {
  const text = (data?.getData('text/plain') ?? '').replace(/\r\n?/g, '\n');
  if (data && excelSource.test(data.getData('text/html'))) {
    const rows = clipboardRows(data, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
    const value = rows?.map(row => row.join('\t')).join('\n') ?? text.replace(/\n$/, '');
    const span = document.createElement('span');
    span.dataset.excelText = '';
    for (const [i, line] of value.split('\n').entries()) {
      if (i) span.append(document.createElement('br'));
      span.append(document.createTextNode(line));
    }
    // 仅序列化上面新建的文本节点和换行，不插入剪贴板的 HTML。
    document.execCommand('insertHTML', false, span.outerHTML);
    return;
  }
  document.execCommand('insertText', false, text);
}

function clipboardRows(data: DataTransfer, height: number, width: number): string[][] | null {
  const html = data.getData('text/html');
  if (html.length > 2_000_000) return null;
  if (html && /<table[\s>]/i.test(html)) {
    // 模板始终离线，只读文本，绝不将剪贴板节点挂入页面。
    const template = document.createElement('template');
    template.innerHTML = html;
    const tables = template.content.querySelectorAll('table');
    if (tables.length !== 1) return null;
    const table = tables[0];
    const excel = excelSource.test(html);
    // Excel 导出网页时用条件注释包裹一行列宽信息。保留正常的空行和隐藏数据。
    const tail = table.rows[table.rows.length - 1];
    if (
      excel &&
      tail?.getAttribute('height') === '0' &&
      tail.style.display === 'none' &&
      /supportMisalignedColumns/i.test(html) &&
      Array.from(tail.cells).every(cell => cell.hasAttribute('width') && !cell.hasChildNodes())
    )
      tail.remove();
    if (
      table.rows.length > height ||
      table.querySelector(
        'td[rowspan]:not([rowspan="1"]),td[colspan]:not([colspan="1"]),th[rowspan]:not([rowspan="1"]),th[colspan]:not([colspan="1"])',
      )
    )
      return null;
    for (const node of table.querySelectorAll('script,style,template')) node.remove();
    if (excel) {
      for (const br of table.querySelectorAll('br')) {
        const next = br.nextSibling;
        if (next?.nodeType === Node.TEXT_NODE) next.textContent = next.textContent?.replace(/^\n[ \t]*/, '') ?? '';
      }
      // HTML 带有排版缩进，纯文本保留真实换行和空格。合并和行列边界仍以 HTML 为准。
      const text = data.getData('text/plain');
      const fields = text && text.length <= 1_000_000 ? parseFields(text, height, width) : null;
      if (
        fields &&
        fields.length === table.rows.length &&
        fields.every(
          (row, i) =>
            row.length === table.rows[i].cells.length &&
            row.every((value, j) => !table.rows[i].cells[j].textContent?.startsWith('"') || value.startsWith('"')),
        )
      )
        return fields;
      const walker = document.createTreeWalker(table, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        node.textContent = (node.textContent ?? '').replace(/\n[ \t]*/g, ' ').replace(/\u00a0/g, ' ');
      }
    }
    for (const br of table.querySelectorAll('br')) br.replaceWith('\n');
    return Array.from(table.rows, row => Array.from(row.cells, cell => cell.textContent ?? ''));
  }
  const text = data.getData('text/plain');
  return text && text.length <= 1_000_000 ? parseFields(text, height, width) : null;
}

function encode(value: string): string {
  return literalCellText(cellSource(document.createTextNode(value))).replace(/\|/g, '\\|');
}

export function pasteTableSelection(view: EditorView, wrapper: HTMLElement, from: () => number, event: ClipboardEvent) {
  const selected = wrapper.querySelectorAll<HTMLTableCellElement>('.md-cell-selected');
  if (selected.length < 2 || !event.clipboardData) return;
  event.preventDefault();
  event.stopPropagation();
  const state = view.state;
  if (state.readOnly || view.composing) return;
  const table = tableAt(state, from());
  if (!table) return;
  const first = selected[0],
    last = selected[selected.length - 1];
  const top = (first.parentElement as HTMLTableRowElement).rowIndex,
    left = first.cellIndex;
  const height = (last.parentElement as HTMLTableRowElement).rowIndex - top + 1;
  const width = last.cellIndex - left + 1;
  const data = clipboardRows(event.clipboardData, height, width);
  const rows = tableRows(state, table);
  const invalid = () => window.alert(t('无法按行列粘贴。请选择足够大的区域，并检查数据是否为规则表格。'));
  if (
    !data?.length ||
    !data[0].length ||
    data[0].length > width ||
    data.some(row => row.length !== data[0].length) ||
    height * width !== selected.length
  )
    return invalid();
  const changes: { from: number; to: number; insert: string }[] = [];
  let occupied = 0;
  for (const [r, row] of data.entries()) {
    for (const [c, text] of row.entries()) {
      const cell = rows[top + r]?.cells[left + c];
      if (
        !cell ||
        (table.name === 'HTMLBlock' &&
          (cell.from === table.from ||
            selected[r * width + c]?.matches('[rowspan]:not([rowspan="1"]),[colspan]:not([colspan="1"])')))
      )
        return invalid();
      const raw = state.sliceDoc(cell.from, cell.to);
      const plain = encode(text) || (top + r === 0 ? '&nbsp;' : '');
      const content = table.name === 'HTMLBlock' ? encodeRich(plain) : plain;
      if (raw.trim() === content) continue;
      if (raw.trim() && raw.trim() !== '&nbsp;') occupied++;
      changes.push({
        from: cell.from,
        to: cell.to,
        insert: table.name === 'HTMLBlock' ? content : ' ' + content + ' ',
      });
    }
  }
  if (!changes.length) return;
  if (
    occupied &&
    !window.confirm(t('粘贴 {0} 行 {1} 列将覆盖 {2} 个非空单元格，是否继续？', data.length, data[0].length, occupied))
  )
    return;
  if (view.state.doc !== state.doc || view.state.readOnly || !wrapper.isConnected) return;
  view.dispatch({ changes, userEvent: 'input.table', annotations: isolateHistory.of('full') });
  view.focus();
}
