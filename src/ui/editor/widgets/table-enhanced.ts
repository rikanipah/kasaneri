/**
 * 受限表格只接受本编辑器生成的标记。单元格保存转义后的 Markdown 文字和显式换行。
 * 覆盖位置在逻辑网格中为 null，不输出重复的 td，也不把源码直接挂到页面。
 */
export const richStart = '<table data-kn-table="1"><thead>';
export type RichCell = {
  text: string;
  across: number;
  down: number;
  align: string;
  fill: string;
  start: number;
  end: number;
};
export type Grid = (RichCell | null)[][];
export const newCell = (text = '', align = ''): RichCell => ({
  text,
  align,
  fill: '',
  across: 1,
  down: 1,
  start: 0,
  end: 0,
});
export const encodeRich = (text: string) =>
  text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/&lt;br&gt;/g, '<br>');
const decode = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
export function richRow(row: Grid[number], header = false) {
  const tag = header ? 'th' : 'td';
  return (
    '<tr>' +
    row
      .map(c => {
        if (!c) return '';
        const attr = (name: string, value: string | number) => (value ? ' ' + name + '="' + value + '"' : '');
        return (
          '<' +
          tag +
          attr('align', c.align) +
          attr('rowspan', c.down > 1 ? c.down : 0) +
          attr('colspan', c.across > 1 ? c.across : 0) +
          attr('bgcolor', c.fill) +
          '>' +
          encodeRich(c.text) +
          '</' +
          tag +
          '>'
        );
      })
      .join('') +
    '</tr>'
  );
}
export function serializeGrid(grid: Grid) {
  return (
    richStart +
    richRow(grid[0], true) +
    '</thead><tbody>' +
    grid
      .slice(1)
      .map(row => richRow(row))
      .join('') +
    '</tbody></table>'
  );
}

export function parseGrid(source: string): Grid | null {
  if (!source.startsWith(richStart) || !source.endsWith('</tbody></table>') || source.includes('\n')) return null;
  const grid: Grid = [];
  const rows = [...source.matchAll(/<tr>(.*?)<\/tr>/g)];
  if (!rows.length || rows.length > 399) return null;
  let width = 0;
  for (const [r, row] of rows.entries()) {
    const line = (grid[r] ??= []);
    let col = 0;
    const cellRE =
      /<(th|td)(?: align="(left|center|right)")?(?: rowspan="(\d{1,3})")?(?: colspan="(\d{1,3})")?(?: bgcolor="(#fff1a8|#cde8ff)")?>((?:[^<]|<br>)*)<\/\1>/g;
    for (const m of row[1].matchAll(cellRE)) {
      while (line[col] !== undefined) col++;
      const cell = newCell(decode(m[6]), m[2] ?? '');
      cell.down = Number(m[3] ?? 1);
      cell.across = Number(m[4] ?? 1);
      cell.fill = m[5] ?? '';
      if (
        !cell.down ||
        !cell.across ||
        r + cell.down > rows.length ||
        (!r && (cell.across !== 1 || cell.down !== 1)) ||
        col + cell.across > (r ? width : 512)
      )
        return null;
      cell.start = row.index! + 4 + m.index! + m[0].indexOf('>') + 1;
      cell.end = cell.start + m[6].length;
      for (let a = r; a < r + cell.down; a++) {
        const target = (grid[a] ??= []);
        for (let b = col; b < col + cell.across; b++) {
          if (target[b] !== undefined) return null;
          target[b] = null;
        }
      }
      line[col] = cell;
    }
    if (!r) width = line.length;
    if (!width || line.length !== width || Array.from(line).some(c => c === undefined)) return null;
  }
  return serializeGrid(grid) === source ? grid : null;
}
