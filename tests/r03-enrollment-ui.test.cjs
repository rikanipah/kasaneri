const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'),
  os = require('node:os'),
  path = require('node:path');
const { Worker } = require('node:worker_threads');
const { ui, mock } = require('./browser-shell.cjs');
const { openLibraryV48, StudyService, DatabaseClient } = require('../dist/storage-test.cjs');

test('R03 real menu and browser enrollment callbacks, both sources, cancel, preserve, reset and undo', async t => {
  const { showContextMenu, createAppBrowser, bindBrowserFooter, highlightBrowserSelection } = await ui();
  const { el, dialogs, choose } = mock(t);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r03-ui-')),
    libraryDir = path.join(root, 'db');
  const now = Date.now() - 86400000,
    db = (await openLibraryV48(libraryDir, path.join(root, 'backup'), now)).repository;
  let client;
  t.after(async () => {
    if (client) await client.close();
    else db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const s = await StudyService.create(db, () => now);
  const parentId = db.create({ kind: 'folder', title: 'A' }).node.id,
    deck = db.zones.createContainer('review', 'custom');
  await s.hierarchyChanged();
  const cards = [];
  for (const kind of ['topic', 'material']) {
    const id = db.create({ parentId, kind: 'cloze', title: kind, content: 'Q', answer: 'A' }).node.id;
    s.register(id, deck);
    s.setEnabled(id, true);
    const grade = (mode, action) => {
      s.start(null, mode);
      const { sessionId, item } = s.focus(id, mode);
      s.grade({ sessionId, token: item.token, revision: item.revision, ...action });
      s.stop(mode);
    };
    grade('cards', { rating: 4 });
    s.changeKind(id, kind);
    s.setPriority(id, 8);
    // Equal timestamps must not make the preceding read win over dismiss.
    grade('reading', { action: 'read' });
    grade('reading', { action: 'dismiss' });
    s.changeKind(id, 'cloze');
    assert.equal(s.nodeState(id).dismissed, true);
    cards.push(db.getNode(id));
  }
  const fresh = db.create({ parentId, kind: 'cloze', title: 'new', content: '', answer: '' }).node;
  s.register(fresh.id);
  db.close();
  client = new DatabaseClient(
    new Worker(path.resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  await client.ready;
  const request = client.request.bind(client),
    noop = async () => {};
  let queued,
    undo,
    reloads = 0;
  const enqueue = fn => (queued = Promise.resolve().then(fn));
  const services = {
    el,
    studyRequest: request,
    enqueue,
    save: noop,
    recordUndo: u => {
      undo = u;
    },
    message: assert.fail,
  };
  const refresh = { counts: noop },
    views = {
      currentCardId: () => null,
      tree: { selectedForMove: () => [] },
      session: {},
      browser: { visible: false },
    };
  const app = createAppBrowser({ services, refresh, views, actions: {}, flags: {}, menus: {} });
  let selected;
  const footer = {
    element: el,
    selectedCards: () => selected,
    enabled: n => n.reviewEnabled,
    setEnabled: app.actions.setEnabled,
    runAction: enqueue,
    reload: async () => {
      reloads++;
    },
    title: el('title'),
    zone: 'main',
    nodes: new Map(),
    selectedIds: new Set(),
  };
  bindBrowserFooter(footer);
  const flags = card => request('nodeStudy', { id: card.id });
  const check = async (card, on) => {
    const f = await flags(card);
    assert.deepEqual([f.dismissed, f.pushEnabled, f.reviewEnabled, f.priority], [!on, false, on, 8]);
  };
  for (const card of cards)
    for (const entry of ['menu', 'browser'])
      for (const mode of ['cancel', 'preserve', 'new']) {
        await check(card, false);
        undo = null;
        choose(mode);
        const count = dialogs.length,
          before = reloads;
        if (entry === 'menu') {
          showContextMenu(
            { services, refresh, views, nodes: {}, actions: { loadLaunch: noop, prerequisiteItems: () => [] } },
            card,
            { clientX: 0, clientY: 0 },
          );
          const menu = el('context-menu').children,
            toggle = menu.find(x => x.dataset.action === '加入／暂停复习');
          assert.equal(toggle.disabled, true);
          await request('nodeStudy', { id: card.id });
          assert.equal(toggle.disabled, false);
          assert.equal(toggle.textContent, '加入复习');
          assert.equal(menu.find(x => x.dataset.action === '搁置／取消搁置').hidden, true);
          toggle.onclick();
        } else {
          selected = (await request('catalog', { nodeIds: [card.id] })).items;
          assert.equal(selected.length, 1);
          highlightBrowserSelection(footer);
          assert.equal(el('browser-enabled').textContent, '加入复习');
          el('browser-enabled').onclick();
        }
        await queued;
        assert.equal(dialogs.length, count + 1);
        if (mode === 'cancel') {
          assert.equal(undo, null);
          assert.equal(reloads, before);
        } else {
          await check(card, true);
          assert.ok(undo);
          await undo.run(() => {});
        }
        await check(card, false);
      }
  selected = [...cards, fresh];
  const n = dialogs.length;
  choose('cancel');
  undo = null;
  el('browser-resume').onclick();
  selected = [];
  await queued;
  assert.equal(dialogs.length, n + 1);
  assert.match(dialogs.at(-1), /3.*2/);
  assert.equal(undo, null);
  assert.equal((await flags(fresh)).reviewEnabled, false);
  for (const c of cards) await check(c, false);
  await request('setCardHold', { id: cards[0].id, hold: true });
  selected = (await request('catalog', { nodeIds: cards.map(x => x.id) })).items;
  highlightBrowserSelection(footer);
  assert.equal(el('browser-resume').disabled, true);
  const last = queued;
  el('browser-resume').onclick();
  assert.equal(queued, last);
  await request('setCardHold', { id: cards[0].id, hold: false });
  for (const c of cards) await check(c, false);
});

test('R03 Alt+5 dispatcher ignores completed and non-test cards and leaves eligible tests enabled', async t => {
  const { bindAppShortcuts } = await ui();
  mock(t);
  const handlers = [];
  document.addEventListener = (event, fn) => {
    if (event === 'keydown') handlers.push(fn);
  };
  document.querySelector = () => null;
  let calls = 0,
    prevented = 0;
  const item = { id: 'card', kind: 'reading', isTest: true, dismissed: true };
  const state = { study: { item }, currentCardId: item.id, mode: 'main' };
  bindAppShortcuts({
    state: {
      getState: () => state,
      getConfiguration: () => ({ shortcuts: { enrollCard: 'Alt+5' } }),
    },
    ui: {
      ignoreKeysOn: () => null,
      session: { study: state.study, enroll: id => { assert.equal(id, item.id); calls++; } },
    },
    services: {}, navigation: {}, actions: {},
  });
  const fire = () =>
    handlers.forEach(fn =>
      fn({
        altKey: true,
        key: '5',
        code: 'Digit5',
        target: { closest: () => null },
        preventDefault: () => prevented++,
        stopImmediatePropagation() {},
      }),
    );
  fire();
  item.dismissed = false;
  item.isTest = false;
  fire();
  assert.deepEqual([calls, prevented], [0, 0]);
  item.isTest = true;
  fire();
  assert.deepEqual([calls, prevented], [1, 1]);
  state.currentCardId = 'other';
  fire();
  assert.equal(calls, 1);
});
