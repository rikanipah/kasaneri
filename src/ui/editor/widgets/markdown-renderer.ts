/** Markdown/表格挂件渲染：初始行数渲染 + 哨兵分块懒加载。 */
import DOMPurify from 'dompurify';
import { renderer } from '../markdown-ext';
import { editRenderedTable } from './table';
import { decorateLinksIn, flushPendingTableRows, pendingTables } from './external-links';
import { discardedWidgets } from '../attachments';

const INITIAL_TABLE_ROWS = 80;
const CHUNK_TABLE_ROWS = 120;

/** Markdown 分支渲染：表格超阈值时先渲染表头 + 首批行，滚动到哨兵再分块补齐。 */
export function renderMarkdownContent(
  wrapper: HTMLElement,
  view: import('@codemirror/view').EditorView,
  value: string,
  tableFrom: number | undefined,
): void {
  const lines = tableFrom !== undefined ? value.split('\n') : null;
  if (lines && lines.length > INITIAL_TABLE_ROWS + 4) {
    const header = lines[0] + '\n' + lines[1];
    const bodyLines = lines.slice(2);
    const initialMd = header + '\n' + bodyLines.slice(0, INITIAL_TABLE_ROWS).join('\n');
    const fragment = DOMPurify.sanitize(renderer.render(initialMd).trimEnd(), { RETURN_DOM_FRAGMENT: true });
    wrapper.replaceChildren(fragment);
    decorateLinksIn(wrapper);
    if (tableFrom !== undefined) editRenderedTable(wrapper, view, tableFrom, () => flushPendingTableRows(wrapper));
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
    }
  } else {
    const fragment = DOMPurify.sanitize(renderer.render(value).trimEnd(), { RETURN_DOM_FRAGMENT: true });
    wrapper.replaceChildren(fragment);
    if (tableFrom !== undefined) editRenderedTable(wrapper, view, tableFrom, () => flushPendingTableRows(wrapper));
    decorateLinksIn(wrapper);
  }
}
