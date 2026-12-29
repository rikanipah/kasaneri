const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ui, mock } = require('./browser-shell.cjs');
const { openLibraryV48, StudyService, DatabaseClient } = require('../dist/storage-test.cjs');

test('满额后待办树菜单、快捷键与实际 Worker 不启动推送，保留主动评价和撤销记录', async t => {
  const { showContextMenu, gradeTreeCard, bindAppShortcuts } = await ui();
  const { el } = mock(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quota-ui-')),
    libraryDir = path.join(root, 'db');
  const now = Date.now() - 86400000;
  const { repository: db } = await openLibraryV48(libraryDir, path.join(root, 'backup'), now);
  let client,
    closed = false;
  t.after(async () => {
    if (client) await client.close();
    if (!closed) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const study = await StudyService.create(db, () => now),
    cfg = study.config();
  await study.saveConfig({ ...cfg, settings: { ...cfg.settings, readingPerDay: 1, newCardWaitDays: 0 } });
  const parentId = db.create({ kind: 'folder', title: '待办' }).node.id;
  await study.hierarchyChanged();
  const cards = ['甲', '乙', '丙'].map(title => {
    const node = db.create({ kind: 'topic', parentId, title, content: '正文' }).node;
    study.register(node.id);
    return node;
  });
  db.close();
  closed = true;
  client = new DatabaseClient(
    new Worker(path.resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  await client.ready;
  const request = client.request.bind(client),
    noop = () => {};
  const { sessionId, item } = await request('reviewStart', { mode: 'reading' });
  const end = await request('reviewGrade', { sessionId, token: item.token, revision: item.revision, action: 'read' });
  assert.equal(end.item, null);
  const card = cards.find(x => x.id !== item.id),
    id = card.id;
  for (const bad of [
    { id, action: 'soon' },
    { id, action: 'read', position: -1 },
    { id, action: 'read', source: 'push' },
  ])
    await assert.rejects(request('gradeTreeReading', bad));
  const laterRefreshes = [];
  let queued,
    undo,
    refreshes = 0;
  const services = {
    el,
    studyRequest: request,
    enqueue: fn => (queued = Promise.resolve().then(fn)),
    save: noop,
    recordUndo: u => (undo = u),
    refreshCounts: () => refreshes++,
    refreshLater: held => laterRefreshes.push(held),
    message: noop,
  };
  const host = {
    busy: false,
    study: end,
    studyRequest: request,
    renderControls: noop,
    present: assert.fail,
    deps: {
      services,
      state: { opensReviewZone: true, patchCardFlags: noop },
      views: { current: () => ({ note: card }) },
      ui: { applyCardBadge: noop },
      readingAndMode: { currentReadingPosition: () => 12 },
    },
  };
  const views = {
    currentCardId: () => id,
    tree: { selectedForMove: () => [] },
    session: { study: end },
    browser: { visible: false },
    gradeTreeReading: (id, action) => gradeTreeCard(host, id, action),
  };
  showContextMenu(
    {
      services,
      refresh: { counts: noop },
      views,
      nodes: {},
      actions: { loadLaunch: async () => {}, prerequisiteItems: () => [] },
    },
    card,
    { clientX: 0, clientY: 0 },
  );
  await request('nodeStudy', { id });
  const buttons = el('context-menu').children;
  const finish = buttons.find(x => x.textContent === '完成');
  assert.equal(finish.disabled, false);
  finish.onclick();
  await queued;
  assert.equal((await request('nodeStudy', { id })).dismissed, true);
  await undo.run(noop);
  assert.equal((await request('nodeStudy', { id })).dismissed, false);
  const handlers = [];
  document.addEventListener = (name, fn) => {
    if (name === 'keydown') handlers.push(fn);
  };
  document.querySelector = () => null;
  const keys = { readDone: 'Alt+1', readLater: 'Alt+2', readSoon: 'Alt+3', readDismiss: 'Alt+4' };
  bindAppShortcuts({
    state: {
      getState: () => ({ study: end, mode: 'main', currentCardId: id, treeReading: 'topic' }),
      getConfiguration: () => ({ shortcuts: keys }),
      getCurrentDraft: () => ({ note: card }),
      getZone: () => null,
    },
    ui: {
      ignoreKeysOn: () => null,
      session: { study: end, gradeTree: views.gradeTreeReading },
    },
    services, navigation: {}, actions: {},
  });
  for (const key of ['1', '2', '3']) {
    const last = queued;
    for (const fn of handlers)
      fn({
        altKey: true,
        key,
        code: 'Digit' + key,
        target: { closest: () => null },
        preventDefault: noop,
        stopImmediatePropagation: noop,
      });
    assert.equal(last === queued, key === '3');
    await queued;
  }
  assert.equal(refreshes, 4);
  assert.deepEqual(laterRefreshes, [false]);
  const snap = await request('reviewRefresh', { mode: 'reading' });
  assert.equal(snap.sessionId, sessionId);
  assert.equal(snap.item, null);
  assert.equal(snap.counts.readingDue, 0);
  await client.close();
  client = null;
  const reopened = (await openLibraryV48(libraryDir, path.join(root, 'backup'), Date.now())).repository;
  try {
    assert.deepEqual(
      reopened
        .query("SELECT action,json_extract(after_state,'$.source') source,undone_at FROM reading_log ORDER BY rowid")
        .all()
        .map(r => [r.action, r.source, r.undone_at !== null]),
      [
        ['read', 'push', false],
        ['dismiss', 'tree', true],
        ['read', 'tree', false],
        ['later', 'tree', false],
      ],
    );
  } finally {
    reopened.close();
  }
});

test('修改显示名快捷键不触发默认待办文件夹、直属日记和恢复，普通同名文件夹可以', async t => {
  const { bindAppShortcuts } = await ui();
  mock(t);
  const handlers = [];
  document.addEventListener = (name, fn) => {
    if (name === 'keydown') handlers.push(fn);
  };
  document.querySelector = () => null;
  const nodes = {
    defaultTodo: { id: 'folder:unfiled', parentId: null, kind: 'folder', title: '默认' },
    diary: { id: 'attached-diary', parentId: 'folder:unfiled', kind: 'folder', title: '日记' },
    restore: { id: 'attached-restore', parentId: 'folder:unfiled', kind: 'folder', title: '恢复' },
    rootDiary: { id: 'root-diary', parentId: null, kind: 'folder', title: '日记' },
    otherRestore: { id: 'other-restore', parentId: 'other-folder', kind: 'folder', title: '恢复' },
  };
  let selected = nodes.defaultTodo;
  const renamed = [];
  bindAppShortcuts({
    state: {
      getState: () => ({
        study: null,
        editing: false,
        answerShown: false,
        currentCardId: null,
        hasTaggableCard: false,
        mode: 'main',
        soloWindow: false,
        browserVisible: false,
      }),
      getConfiguration: () => ({ shortcuts: { rename: 'F2' } }),
      getCurrentDraft: () => null,
      getSelectedNode: () => selected,
      getDirectoryCollapsed: () => false,
      getZone: () => null,
    },
    ui: { ignoreKeysOn: () => null, session: {} },
    services: {},
    cards: {},
    navigation: {},
    actions: { renameNode: node => renamed.push(node) },
  });
  const pressRename = () => {
    let prevented = 0;
    for (const fn of handlers)
      fn({
        key: 'F2',
        code: 'F2',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        isComposing: false,
        repeat: false,
        target: { closest: () => null },
        preventDefault: () => prevented++,
        stopImmediatePropagation: () => {},
      });
    return prevented;
  };
  for (const key of ['defaultTodo', 'diary', 'restore']) {
    selected = nodes[key];
    pressRename();
    assert.deepEqual(renamed, [], key + ' 不应触发 renameNode');
  }
  for (const key of ['rootDiary', 'otherRestore']) {
    selected = nodes[key];
    pressRename();
    assert.equal(renamed.length, 1, key + ' 应触发 renameNode');
    assert.equal(renamed.pop(), nodes[key]);
  }
});
