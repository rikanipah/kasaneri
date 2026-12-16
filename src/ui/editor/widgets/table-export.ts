/** 增强表导出为管道 Markdown，合并内容留在左上格，其余占位留空。 */
import DOMPurify from 'dompurify';
import { t } from '../../../core/i18n';
import { renderer } from '../markdown-ext';
import { escapeUnknownTags } from '../text-styles';
import { parseGrid, richStart, type Grid } from './table-enhanced';

function pipeText(text: string) {
  return text
    .replace(/\|/g, (_, offset: number) => {
      // 奇数个反斜线已转义竖线，偶数个反斜线只表示文本本身。
      let start = offset;
      while (start > 0 && text[start - 1] === '\\') start--;
      return (offset - start) % 2 ? '|' : '\\|';
    })
    .replace(/\r\n?|\n/g, '<br>');
}

export function pipeTable(grid: Grid): string {
  const header = grid[0];
  if (!header?.length) return '';
  const line = (cells: string[]) => '| ' + cells.join(' | ') + ' |';
  const rows = grid.map(row => line(row.map(cell => pipeText(cell?.text ?? ''))));
  const alignment = header.map(cell => {
    switch (cell?.align) {
      case 'left':
        return ':---';
      case 'right':
        return '---:';
      case 'center':
        return ':---:';
      default:
        return '---';
    }
  });
  rows.splice(1, 0, line(alignment));
  return rows.join('\n');
}

// 只从逻辑网格生成离线页面，不带入编辑器控件、当前选区和本机显示偏好。
function htmlTable(grid: Grid) {
  const table = document.createElement('table');
  const head = table.createTHead(),
    body = table.createTBody();
  grid.forEach((line, r) => {
    const row = (r ? body : head).insertRow();
    for (const cell of line) {
      if (!cell) continue;
      const td = document.createElement(r ? 'td' : 'th');
      if (cell.down > 1) td.rowSpan = cell.down;
      if (cell.across > 1) td.colSpan = cell.across;
      if (cell.align) td.style.textAlign = cell.align;
      if (cell.fill) td.setAttribute('bgcolor', cell.fill);
      const fragment = DOMPurify.sanitize(renderer.renderInline(escapeUnknownTags(cell.text)), {
        RETURN_DOM_FRAGMENT: true,
        // KaTeX 的源公式只作为 MathML 注释保留，避免清洗后成为重复的可见文本。
        ADD_TAGS: ['semantics', 'annotation'],
      });
      // 使用无需外部字体和脚本的 MathML。解析失败时保留原公式。
      for (const math of fragment.querySelectorAll('[data-math-source]')) {
        math.replaceWith(math.querySelector('math') ?? '$' + math.getAttribute('data-math-source') + '$');
      }
      for (const img of fragment.querySelectorAll('img'))
        img.replaceWith('![' + img.alt + '](' + (img.getAttribute('src') ?? '') + ')');
      for (const link of fragment.querySelectorAll('a[data-file-link]'))
        link.replaceWith(link.textContent + ' (' + link.getAttribute('data-file-link') + ')');
      td.append(fragment);
      row.append(td);
    }
  });
  return (
    '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'; base-uri \'none\'"><title>Table</title>' +
    '<style>body{font:16px/1.5 system-ui;color:#222;background:white}table{border-collapse:collapse}th,td{border:1px solid #bbb;padding:.35em .65em;text-align:left;white-space:pre-wrap}</style></head><body>' +
    table.outerHTML +
    '</body></html>'
  );
}

export async function saveTableFile(source: string, format: 'md' | 'html') {
  if (source.includes('\ufffc')) return window.alert(t('表格含有附件，请使用选卡导出以保留附件。'));
  try {
    let output = source;
    if (source.startsWith(richStart)) {
      const grid = parseGrid(source);
      if (!grid) throw Error('invalid grid');
      if (
        format === 'md' &&
        !window.confirm(t('导出为 Markdown 将移除底色并拆开合并单元格。合并内容保留在左上格，原表不变。继续吗？'))
      )
        return;
      output = format === 'md' ? pipeTable(grid) : htmlTable(grid);
    }
    await window.reading.saveTable(format, output);
  } catch (error) {
    const message = String(error);
    if (message.includes('EEXIST')) return window.alert(t('同名文件已存在，请换一个文件名。'));
    if (message.includes('EFBIG')) return window.alert(t('单张表格导出不能超过 8 MiB。'));
    window.alert(t('表格导出失败，请检查文件名、权限和可用空间，或换一个新文件名。'));
  }
}
