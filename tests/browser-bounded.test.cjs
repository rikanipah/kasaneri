const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');
const { Repository, CardCatalog } = require('../dist/storage-test.cjs');

const scratch = mkdtempSync(join(tmpdir(), 'kn-browser-bounded-'));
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
  platform: 'node',
  format: 'cjs',
  bundle: true,
  outfile,
});
const { reloadBrowser, highlightBrowserSelection, ReviewBrowserTable, TreeSelection, rowHeight } = require(outfile);

test('复习浏览按需加载：无深目标时首开仅拉首批，滚至底部按游标续页', async () => {
  const total = 25000;
  const calls = [];
  let registeredLoader = null;
  const query = { value: '' };
  const host = {
    visible: true,
    zone: 'review',
    sequence: 0,
    activeId: null,
    folderId: null,
    pickOptions: null,
    kinds: new Set(),
    statuses: new Set(),
    conflicts: new Map(),
    selectedIds: new Set(),
    nodes: new Map(),
    title: { isConnected: true },
    total: 0,
    shown: 0,
    filtersChanged: 0,
    element: name => (name === 'browser-query' ? query : { replaceChildren() {}, append() {} }),
    selectedCards: () => [...host.selectedIds].map(key => host.nodes.get(key)),
    enabled: row => row.reviewEnabled,
    beforeQuery: async () => {},
    showInformation: async () => {
      host.shown++;
    },
    highlight: () => highlightBrowserSelection(host),
    highlightFilters: () => {
      host.filtersChanged++;
    },
  };
  global.document = { createElement: () => ({}) };
  global.window = {
    reading: {
      request: async (_action, input) => {
        calls.push(input);
        const start = input.offset;
        const size = Math.max(0, Math.min(input.limit, total - start));
        const items = Array.from({ length: size }, (_, i) => ({
          id: 'c-' + String(start + i).padStart(6, '0'),
          kind: 'cloze',
          reviewReady: true,
        }));
        return {
          items,
          offset: start,
          limit: input.limit,
          total: input.countTotal ? total : -1,
          totalCapped: false,
          nextCursor: size === input.limit ? { sortValue: start + size, id: items.at(-1).id } : null,
        };
      },
    },
  };
  host.reviewTable = Object.assign(Object.create(ReviewBrowserTable.prototype), {
    sortKey: 'created',
    direction: 'asc',
    head: { offsetHeight: 32 },
    positions: new Map(),
    selection: new TreeSelection(),
    scroll: { top: 0, maximum: 0, clientHeight: 500, scrollTop: 0 },
    setLoader(fn) {
      registeredLoader = fn;
    },
    renderRows() {
      this.scroll.maximum = this.items.length * rowHeight;
    },
    markSelection() {},
    actions: { select() {} },
  });

  await reloadBrowser(host);
  assert.equal(calls.length, 1);
  assert.equal(host.nodes.size, 10000);
  assert.equal(host.total, total);
  assert.ok(typeof registeredLoader === 'function');

  await registeredLoader();
  assert.equal(calls.length, 2);
  assert.equal(host.nodes.size, 20000);
  assert.ok(calls[1].cursor);

  await registeredLoader();
  assert.equal(calls.length, 3);
  assert.equal(host.nodes.size, total);
  assert.equal(registeredLoader, null);
});

test('浏览树查询受上限约束，不一次性全表拉取超量节点', () => {
  const db = new Repository(join(scratch, 'tree-bounded'));
  try {
    const folder = {
      id: 'f-tree',
      parentId: null,
      sourceId: null,
      kind: 'folder',
      title: 'Root',
      content: '',
      answer: '',
      anchor: null,
      position: 0,
    };
    const cards = Array.from({ length: 120 }, (_, i) => ({
      ...folder,
      parentId: folder.id,
      kind: 'material',
      id: 'm-' + String(i).padStart(4, '0'),
      position: i + 1,
      title: 'Card ' + i,
      content: 'body',
      answer: '',
    }));
    db.importData([folder, ...cards], 'tree-bounded');
    const catalog = new CardCatalog(db);
    const branches = catalog.tree({ limit: 25 });
    const matchedCount = branches.reduce((sum, b) => sum + b.items.length, 0);
    assert.equal(matchedCount, 25);
  } finally {
    db.close();
  }
});
