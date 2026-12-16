/** Markdown/表格挂件渲染：初始行数渲染 + 哨兵分块懒加载。 */
import DOMPurify from 'dompurify';
import { escapeUnknownTags } from '../text-styles';
import { renderer } from '../markdown-ext';
import { EDITABLE_TABLE_LINES, tableAt } from './table-source';
import { parseGrid } from './table-enhanced';
import { installTableLayout } from './table-layout';
import { editRenderedTable } from './table';
import { decorateLinksIn, flushPendingTableRows, pendingTables } from './external-links';
import { discardedWidgets } from '../attachments';

const INITIAL_TABLE_ROWS = 80;
const CHUNK_TABLE_ROWS = 120;
// 编辑导致表格重新渲染时保持当前展开范围，避免深处的选区跳回第一批。
const expandedTable = new WeakMap<import('@codemirror/view').EditorView, number>();

/** 仅为有完整语法树的普通表挂载编辑层。大表继续分块展示和源码编辑。 */
function attachTableEditing(
  wrapper: HTMLElement,
  view: import('@codemirror/view').EditorView,
  tableFrom: number | undefined,
): void {
  if (tableFrom === undefined) return;
  const node = tableAt(view.state, tableFrom);
  if (!node || node.from !== tableFrom || node.parent?.name !== 'Document') return;
  const table = wrapper.querySelector('table');
  if (view.state.doc.lineAt(node.to).number - view.state.doc.lineAt(node.from).number >= EDITABLE_TABLE_LINES) return;
  if (!table || table.querySelector('tr:not(.md-table-sentinel) > :is([rowspan],[colspan])')) return;
  installTableLayout(wrapper, view, table, tableFrom);
  if (view.state.readOnly) return;
  editRenderedTable(wrapper, view, tableFrom, () => {
    expandedTable.set(view, tableFrom);
    flushPendingTableRows(wrapper);
  });
}

/** Markdown 分支渲染：表格超阈值时先渲染表头 + 首批行，滚动到哨兵再分块补齐。 */
export function renderMarkdownContent(
  wrapper: HTMLElement,
  view: import('@codemirror/view').EditorView,
  value: string,
  tableFrom: number | undefined,
): void {
  const grid = tableFrom === undefined ? null : parseGrid(value);
  if (grid && tableFrom !== undefined) {
    const table = document.createElement('table');
    const head = table.createTHead(),
      body = table.createTBody();
    grid.forEach((row, r) => {
      const tr = (r ? body : head).insertRow();
      for (const cell of row) {
        const el = document.createElement(r ? 'td' : 'th');
        tr.append(el);
        if (!cell) {
          el.hidden = true;
          continue;
        }
        el.rowSpan = cell.down;
        el.colSpan = cell.across;
        if (cell.align) el.style.textAlign = cell.align;
        if (cell.fill) {
          el.style.backgroundColor = cell.fill;
          el.style.color = '#222';
        }
        const inline = escapeUnknownTags(cell.text);
        el.append(DOMPurify.sanitize(renderer.renderInline(inline), { RETURN_DOM_FRAGMENT: true }));
      }
    });
    wrapper.dataset.enhanced = 'true';
    const frame = document.createElement('div');
    frame.className = 'md-table-frame';
    frame.append(table);
    wrapper.append(frame);
    installTableLayout(wrapper, view, table, tableFrom);
    if (!view.state.readOnly) editRenderedTable(wrapper, view, tableFrom);
    decorateLinksIn(wrapper);
    return;
  }
  const lines = tableFrom !== undefined ? value.split('\n') : null;
  const expanded =
    tableFrom !== undefined && expandedTable.get(view) === tableFrom && lines && lines.length <= EDITABLE_TABLE_LINES;
  if (lines && lines.length > INITIAL_TABLE_ROWS + 2 && !expanded) {
    const header = lines[0] + '\n' + lines[1];
    const bodyLines = lines.slice(2);
    const initialMd = header + '\n' + bodyLines.slice(0, INITIAL_TABLE_ROWS).join('\n');
    const fragment = DOMPurify.sanitize(renderer.render(initialMd).trimEnd(), { RETURN_DOM_FRAGMENT: true });
    wrapper.replaceChildren(fragment);
    decorateLinksIn(wrapper);
    const table = wrapper.querySelector('table');
    const tbody = table?.tBodies[0];
    if (tbody) {
      let cursor = INITIAL_TABLE_ROWS;
      let observer: IntersectionObserver | null = null;
      let scrollCleanup: (() => void) | null = null;
      const colCount = Math.max(1, table.rows[0]?.cells.length || 1);
      const sentinel = document.createElement('tr');
      sentinel.className = 'md-table-sentinel';
      const td = document.createElement('td');
      td.colSpan = colCount;
      td.style.cssText = 'height:24px;opacity:0.55;text-align:center;font-size:12px;';
      td.textContent = `… (+${bodyLines.length - cursor})`;
      sentinel.append(td);
      tbody.append(sentinel);

      const cleanup = () => {
        if (observer) {
          observer.disconnect();
          observer = null;
        }
        if (scrollCleanup) {
          scrollCleanup();
          scrollCleanup = null;
        }
        if (sentinel.parentNode) sentinel.remove();
        pendingTables.delete(wrapper);
      };

      const appendChunk = (size: number) => {
        if (cursor >= bodyLines.length || discardedWidgets.has(wrapper)) {
          cleanup();
          return;
        }
        const slice = bodyLines.slice(cursor, cursor + size);
        cursor += slice.length;
        const chunkMd = header + '\n' + slice.join('\n');
        const chunkFrag = DOMPurify.sanitize(renderer.render(chunkMd).trimEnd(), { RETURN_DOM_FRAGMENT: true });
        const chunkBody = chunkFrag.querySelector('tbody');
        if (chunkBody) {
          decorateLinksIn(chunkBody);
          const rows = Array.from(chunkBody.children);
          for (const r of rows) tbody.insertBefore(r, sentinel);
        }
        if (cursor >= bodyLines.length) {
          cleanup();
          view.requestMeasure();
        } else {
          td.textContent = `… (+${bodyLines.length - cursor})`;
        }
      };

      if (typeof IntersectionObserver !== 'undefined') {
        observer = new IntersectionObserver(
          entries => {
            if (discardedWidgets.has(wrapper)) {
              cleanup();
              return;
            }
            if (entries.some(e => e.isIntersecting)) appendChunk(CHUNK_TABLE_ROWS);
          },
          { rootMargin: '600px 0px' },
        );
        observer.observe(sentinel);
      } else {
        const scrollEl = view.scrollDOM;
        const onScroll = () => {
          if (discardedWidgets.has(wrapper)) {
            cleanup();
            return;
          }
          const sRect = sentinel.getBoundingClientRect();
          const vRect = scrollEl.getBoundingClientRect();
          if (sRect.top <= vRect.bottom + 600) appendChunk(CHUNK_TABLE_ROWS);
        };
        scrollEl.addEventListener('scroll', onScroll, { passive: true });
        scrollCleanup = () => scrollEl.removeEventListener('scroll', onScroll);
      }

      pendingTables.set(wrapper, {
        flush: () => {
          while (cursor < bodyLines.length && !discardedWidgets.has(wrapper)) {
            appendChunk(bodyLines.length - cursor);
          }
          cleanup();
        },
        cancel: cleanup,
      });
      attachTableEditing(wrapper, view, tableFrom);
    }
  } else {
    const fragment = DOMPurify.sanitize(renderer.render(value).trimEnd(), { RETURN_DOM_FRAGMENT: true });
    wrapper.replaceChildren(fragment);
    // 在添加拖列按钮之前识别空列，保留短标题和数字列的自然宽度。
    const table = tableFrom === undefined ? null : wrapper.querySelector('table');
    if (table?.tHead && table.rows.length < EDITABLE_TABLE_LINES) {
      const rows = Array.from(table.rows);
      for (const header of table.tHead.rows[0]?.cells ?? []) {
        const column = header.cellIndex;
        if (
          rows.every(row => {
            const cell = row.cells[column];
            return cell && !cell.childElementCount && !cell.textContent?.trim();
          })
        )
          header.classList.add('md-empty-column');
      }
    }
    attachTableEditing(wrapper, view, tableFrom);
    decorateLinksIn(wrapper);
  }
}
