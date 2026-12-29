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
      "export { CardBrowser } from './browser';",
      "export { reloadBrowser } from './browser-reload';",
      "export { highlightBrowserSelection } from './browser-layout';",
      "export { ReviewBrowserTable } from './browser-table';",
      "export { TreeSelection } from '../trees';",
      "export { rowHeight } from './browser-table-columns';",
      "export { bindWindowEvents } from '../workspace/window-events';",
      "export { StudySession } from '../workspace/session';",
    ].join('\n'),
    resolveDir: join(__dirname, '../src/ui/browser'),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  outfile,
});
const {
  CardBrowser,
  reloadBrowser,
  highlightBrowserSelection,
  ReviewBrowserTable,
  TreeSelection,
  rowHeight,
  bindWindowEvents,
  StudySession,
} = require(outfile);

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

test('03-01 浏览器保持只读：移除空保存接口后，关窗/切库/开始复习仍严格守住真实保存门槛', async () => {
  assert.equal('flushEdit' in CardBrowser.prototype, false);
  assert.equal('hasUnsavedEdit' in CardBrowser.prototype, false);
  assert.equal(typeof CardBrowser.prototype.reloadEdit, 'function');

  // 1) StudySession.start：浏览器打开时，若真实保存失败，不得隐藏浏览器或进入复习；重试成功后再隐藏并进入
  let failSave = true;
  let saveCalls = 0;
  let reviewStarts = 0;
  const browserStub = {
    visible: true,
    hideCount: 0,
    hide() {
      this.visible = false;
      this.hideCount++;
    },
    async refresh() {},
  };
  const session = new StudySession({
    services: {
      request: async () => null,
      enqueue: async fn => fn(),
      save: async () => {
        saveCalls++;
        if (failSave) throw Error('disk full');
      },
      open: async () => {},
      refreshCounts: async () => {},
      refreshLater: async () => {},
      message: () => {},
      recordUndo: () => {},
      canUndo: () => false,
    },
    views: {
      browser: () => browserStub,
      tree: () => ({ update() {}, reveal() {}, setReviewDue() {} }),
      editors: () => null,
      current: () => null,
      emptyWorkspace: () => {},
    },
    state: {
      settings: () => ({ showHardRating: true, showEasyRating: true }),
      highlights: () => ({}),
      opensReviewZone: false,
      pinnedReturnCard: () => null,
      clearPinnedReturnCard: () => {},
      patchCardFlags: () => {},
      clearCardFlags: () => {},
    },
    readingAndMode: {
      currentReadingPosition: () => 0,
      readingPosition: () => 0,
      editorMode: () => 'live',
      setEditorMode: () => {},
    },
    ui: {
      hideStudyMenu: () => {},
      applyCardBadge: () => {},
      onPresentationChange: () => {},
      scrollEditorTo: () => {},
      shortcutKey: () => '',
      shortcutTitle: label => label,
      flashCardNotice: () => {},
    },
  });
  session.studyRequest = async action => {
    if (action === 'reviewStart') {
      reviewStarts++;
      return { mode: 'cards', sessionId: 's1', item: null, dueCount: 0, folderId: null, folderTitle: '' };
    }
    return null;
  };
  session.applyPresentation = () => {};

  await assert.rejects(() => session.start('cards'), /disk full/);
  assert.equal(saveCalls, 1);
  assert.equal(browserStub.visible, true);
  assert.equal(browserStub.hideCount, 0);
  assert.equal(reviewStarts, 0);

  failSave = false;
  await session.start('cards');
  assert.equal(saveCalls, 2);
  assert.equal(browserStub.visible, false);
  assert.equal(browserStub.hideCount, 1);
  assert.equal(reviewStarts, 1);

  // 2) bindWindowEvents：浏览器打开时，关窗与切库保存失败不得确认关闭或通过门槛，重试成功后放行
  let onCloseRequested;
  let onSwitchSave;
  let confirmedClose = 0;
  let writeRequests = 0;
  const prevWindow = global.window;
  const prevDocument = global.document;
  const prevPerf = global.performance;
  const prevHTMLElement = global.HTMLElement;
  global.HTMLElement = class {};
  global.document = {
    body: { inert: false },
    activeElement: null,
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  global.performance = { getEntriesByName: () => [{}] };
  global.window = {
    reading: {
      onZoneActivate() {},
      onFocusTodoCard() {},
      onExportParameters() {},
      onSwitchSave(cb) {
        onSwitchSave = cb;
      },
      onCardMoveSave() {},
      onCloseRequested(cb) {
        onCloseRequested = cb;
      },
      onNodeRenamed() {},
      onNodeRemoved() {},
      onCardSaved() {},
      onStudyChanged() {},
      onDirectoryMoved() {},
      onSyncedContent() {},
      uiStateSet: async () => {},
      confirmClose() {
        confirmedClose++;
      },
    },
  };
  try {
    let closeSaveFails = true;
    let switchSaveFails = true;
    const editorStub = {
      current: { note: { id: 'card-1' } },
      saveFailures: 0,
      hasPendingEdits: true,
      hasPendingCurrentEdits: false,
      forgetDraft() {},
      getDraft() {
        return null;
      },
      lockCardMove() {
        return null;
      },
    };
    const tasks = [];
    bindWindowEvents({
      flags: {
        mode: 'main',
        zone: null,
        hasZoneTree: false,
        soloBrowser: false,
        soloCard: null,
        soloWindow: false,
      },
      services: {
        request: async action => {
          if (action === 'settingSet') writeRequests++;
          return null;
        },
        studyRequest: async () => null,
        enqueue: task => {
          const p = task().catch(() => {});
          tasks.push(p);
          return p;
        },
        open: async () => {},
        save: async () => {
          if (closeSaveFails) {
            editorStub.saveFailures++;
            throw Error('write failed');
          }
          if (switchSaveFails) {
            editorStub.saveFailures++;
            throw Error('switch write failed');
          }
          editorStub.hasPendingEdits = false;
        },
        emptyWorkspace() {},
        commitFocusedTableCell: () => true,
      },
      views: {
        workspaceEditor: editorStub,
        session: { study: null, answerShown: false, editing: false, applyPresentation() {}, renderControls() {} },
        tree: {
          byDueDate: false,
          nodes: new Map(),
          selectedNode: () => null,
          update() {},
          reveal: async () => {},
          refresh: async () => {},
          reset: async () => {},
        },
        browser: { visible: true, refresh: async () => {} },
        zoneTriage: null,
      },
      state: {
        setActiveReviewDeckId() {},
        setActiveFolderId() {},
        setPinnedReturnCardId() {},
        setConfiguration() {},
        applyConfiguration() {},
      },
      refresh: {
        renderBreadcrumbs: async () => {},
        refreshCounts: async () => {},
        refreshRelations: async () => {},
        refreshAnchors: async () => {},
        refreshStudyView: async () => {},
        refreshZoneTree: async () => {},
        refreshAfterDirectoryRemoval: async () => {},
        recordCreation() {},
      },
    });

    // 关窗写入失败：不得 confirmClose，页面解除 inert
    onCloseRequested();
    await Promise.all(tasks.splice(0));
    assert.equal(confirmedClose, 0);
    assert.equal(writeRequests, 0);
    assert.equal(global.document.body.inert, false);

    // 切库写入失败：返回 false，取消后恢复交互
    closeSaveFails = false;
    assert.equal(await onSwitchSave('tok-1', 'save', false), false);
    assert.equal(await onSwitchSave('tok-1', 'cancel', false), false);
    assert.equal(global.document.body.inert, false);

    // 切库重试成功：返回 true，取消后恢复交互，再测试关窗重试成功
    switchSaveFails = false;
    assert.equal(await onSwitchSave('tok-2', 'save', false), true);
    assert.equal(await onSwitchSave('tok-2', 'cancel', false), false);

    onCloseRequested();
    await Promise.all(tasks.splice(0));
    assert.equal(confirmedClose, 1);
    assert.equal(writeRequests, 1);
  } finally {
    global.window = prevWindow;
    global.document = prevDocument;
    global.performance = prevPerf;
    global.HTMLElement = prevHTMLElement;
  }
});
