const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');
const { Repository, CardCatalog } = require('../dist/storage-test.cjs');

// 直接用实际渲染入口和表格定位逻辑，只有 DOM、IPC 由小型宿主替代。
const scratch = mkdtempSync(join(tmpdir(), 'review-browser-'));
after(() => rmSync(scratch, { recursive: true, force: true, maxRetries: 3 }));
const outfile = join(scratch, 'browser.cjs');
buildSync({
  stdin: {
    contents: [
      "export { reloadBrowser } from './browser-reload';",
      "export { highlightBrowserSelection } from './browser-layout';",
      "export { ReviewBrowserTable } from './browser-table';",
      "export { TreeSelection } from '../trees';",
      "export { rowHeight } from './browser-table-columns';",
    ].join('\n'),
    resolveDir: join(__dirname, '../src/ui/browser'),
  },
  platform: 'node', format: 'cjs', bundle: true, outfile,
});
const { reloadBrowser, highlightBrowserSelection, ReviewBrowserTable, TreeSelection, rowHeight } = require(outfile);
const id = i => 'row-' + String(i).padStart(6, '0');

function browser(request, sortKey = 'created', direction = 'asc') {
  const query = { value: '匹配文本' };
  const host = {
    visible: true, zone: 'review', sequence: 0, activeId: null, folderId: null, pickOptions: null,
    kinds: new Set(), statuses: new Set(), conflicts: new Map(), selectedIds: new Set(), nodes: new Map(),
    title: { isConnected: true }, total: 0, shown: 0, filtersChanged: 0,
    element: name => name === 'browser-query' ? query : { replaceChildren() {}, append() {} },
    selectedCards: () => [...host.selectedIds].map(key => host.nodes.get(key)),
    enabled: row => row.reviewEnabled,
    beforeQuery: async () => {},
    showInformation: async () => { host.shown++; },
    highlight: () => highlightBrowserSelection(host),
    highlightFilters: () => { host.filtersChanged++; },
  };
  global.document = { createElement: () => ({}) };
  global.window = { reading: { request: async (action, input) => {
    assert.equal(action, 'catalog');
    return request(input);
  } } };
  host.reviewTable = Object.assign(Object.create(ReviewBrowserTable.prototype), {
    sortKey, direction, head: { offsetHeight: 32 }, positions: new Map(), selection: new TreeSelection(),
    // 浏览器会把写入的滚动位置限制在已渲染的高度内。
    scroll: {
      top: 0, maximum: 0, clientHeight: 500,
      get scrollTop() { return this.top; },
      set scrollTop(value) { this.top = Math.max(0, Math.min(this.maximum, value)); },
    },
    renderRows() {
      this.scroll.maximum = this.items.length * rowHeight + this.head.offsetHeight - this.scroll.clientHeight;
    },
    markSelection() {},
    actions: { select(ids, active) {
      host.selectedIds = new Set(ids);
      host.activeId = active;
      host.highlight();
    } },
  });
  return host;
}

test('复习浏览检索：实际封顶时游标和偏移两路均可跳到末行，重复标题排序不漏不重', async () => {
  const db = new Repository(join(scratch, 'library'));
  try {
    const count = 10037;
    const folder = { id: 'deck', parentId: null, sourceId: null, kind: 'folder', title: '组',
      content: '', answer: '', anchor: null, position: 0 };
    const rows = Array.from({ length: count }, (_, i) => ({
      ...folder, parentId: folder.id, kind: 'cloze', id: id(i), position: i + 1,
      title: '同名', content: '匹配文本', answer: '答案',
    }));
    db.importData([folder, ...rows, { ...rows[0], kind: 'material', id: 'other-kind' },
      { ...rows[0], id: 'other-text', content: '无关内容' }], 'review-browser');
    const catalog = new CardCatalog(db);
    for (const [sort, direction] of [['created', 'asc'], ['title', 'desc']]) {
      const calls = [];
      const host = browser(input => {
        const page = catalog.list(input);
        calls.push({ input, total: page.total, capped: page.totalCapped, cursor: page.nextCursor });
        return page;
      }, sort, direction);
      host.folderId = folder.id;
      const expected = rows.map(row => row.id);
      if (direction === 'desc') expected.reverse();
      await reloadBrowser(host, false, expected.at(-1));
      assert.equal(host.total, count);
      assert.equal(host.nodes.size, count);
      assert.deepEqual(host.reviewTable.items.map(row => row.id), expected);
      assert.equal(host.activeId, expected.at(-1));
      assert.equal(host.filtersChanged, 0);
      assert.deepEqual(calls.map(call => [call.input.offset, call.input.countTotal, call.total]),
        [[0, true, 10000], [10000, false, -1]]);
      assert.equal(calls[0].capped, true);
      assert.equal(Boolean(calls[0].cursor), sort === 'created');
      assert.deepEqual(calls[1].input.cursor, calls[0].cursor);
      assert.equal(calls[1].input.folderId, folder.id);
      assert.deepEqual(calls[1].input.kinds, ['cloze']);
      assert.equal(calls[1].input.query, '匹配文本');
      const table = host.reviewTable;
      assert.ok(table.scroll.scrollTop > 10000 * rowHeight);
      table.focus(expected[0]);
      assert.equal(table.scroll.scrollTop, 0);
      table.focus(expected[9999]);
      table.select(expected[10001], { shiftKey: true });
      assert.deepEqual([...host.selectedIds], expected.slice(9999, 10002));
      assert.equal(document.title, '复习浏览（共 10037 张 · 已选 3 张）');
      table.focus(expected.at(-1));
      assert.equal(host.activeId, expected.at(-1));
      assert.equal(document.title, '复习浏览（共 10037 张 · 已选 1 张）');
    }
  } finally {
    db.close();
  }
});

function fixture(count, input, capped = count > 10000) {
  const { offset, limit, countTotal } = input;
  const items = Array.from({ length: Math.max(0, Math.min(limit, count - offset)) },
    (_, i) => ({ id: id(offset + i), kind: 'cloze', reviewReady: true }));
  return {
    items, limit, offset,
    total: !countTotal ? -1 : capped ? 10000 : count,
    totalCapped: countTotal && capped,
  };
}

test('复习浏览整页边界：仅封顶且满页时探测下一页，精确计数不多查', async () => {
  for (const [count, capped, pages] of [
    [0, false, 1], [9999, false, 1], [10000, false, 1], [10001, true, 2],
    [20000, false, 2], [20000, true, 3], [20001, true, 3],
  ]) {
    let calls = 0;
    const host = browser(input => {
      assert.equal(input.offset, calls * 10000);
      assert.equal(input.countTotal, calls === 0);
      assert.equal(input.sort, 'state');
      assert.equal(input.direction, 'desc');
      assert.deepEqual(input.statuses, ['conflict', 'new']);
      assert.deepEqual(input.conflictIds, ['example']);
      assert.ok(++calls <= pages);
      return fixture(count, input, capped);
    }, 'state', 'desc');
    host.statuses = new Set(['conflict', 'new']);
    host.conflicts.set('example', []);
    host.activeId = id(count - 1);
    await reloadBrowser(host);
    assert.equal(calls, pages);
    assert.equal(host.total, count);
    assert.equal(host.nodes.size, count);
    assert.equal(host.activeId, count ? id(count - 1) : null);
    assert.equal(host.shown, 1);
    assert.ok(document.title.includes('共 ' + count + ' 张'));
  }
});

test('复习浏览续页失败、过期或关闭时不得发布半页或清空筛选', async () => {
  for (const state of ['closed', 'stale', 'failed']) {
    const host = browser(input => {
      if (input.offset === 0) return fixture(10037, input);
      if (state === 'failed') throw Error('page error');
      if (state === 'closed') host.visible = false;
      if (state === 'stale') host.sequence++;
      return fixture(10037, input);
    });
    host.folderId = 'deck';
    host.nodes.set('previous', { id: 'previous' });
    host.total = 1;
    const pending = reloadBrowser(host, false, 'missing');
    if (state === 'failed') await assert.rejects(pending, /page error/);
    else await pending;
    assert.equal(host.shown, 0);
    assert.equal(host.total, 1);
    assert.deepEqual([...host.nodes.keys()], ['previous']);
    assert.equal(host.folderId, 'deck');
    assert.equal(host.filtersChanged, 0);
  }
});
