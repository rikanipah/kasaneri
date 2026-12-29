const { test } = require('node:test'),
  assert = require('node:assert/strict');
const { ui, mock } = require('./browser-shell.cjs'),
  { Worker } = require('node:worker_threads');
const fs = require('node:fs'),
  { tmpdir } = require('node:os'),
  { join, resolve } = require('node:path');
const { openLibraryV48, StudyService, DatabaseClient } = require('../dist/storage-test.cjs');
const mixed = '所选卡片中包含处于留存判断的卡片，无法执行此操作。请分开选择。';
async function setup(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'held-')),
    libraryDir = join(root, 'library');
  const db = (await openLibraryV48(libraryDir, join(root, 'backup'), Date.now())).repository;
  let client,
    closed = false;
  t.after(async () => {
    if (client) await client.close();
    if (!closed) db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const study = await StudyService.create(db);
  const parentId = db.create({ kind: 'folder', title: 'folder' }).node.id;
  await study.hierarchyChanged();
  const ids = ['topic', 'material', 'cloze'].map(kind => {
    const id = db.create({
      kind,
      parentId,
      title: 'visible ' + kind,
      content: 'body',
      answer: kind === 'cloze' ? 'A' : '',
    }).node.id;
    study.register(id);
    return id;
  });
  study.setEnabled(ids[2], true);
  return {
    db,
    study,
    ids,
    async connect() {
      db.close();
      closed = true;
      client = new DatabaseClient(
        new Worker(resolve('dist/worker.cjs'), {
          workerData: { libraryDir, trashDir: join(root, 'trash'), expectedSchema: 48, locale: 'zh-CN' },
        }),
        () => {},
      );
      await client.ready;
      return client.request.bind(client);
    },
  };
}
test('R04 browser tree and table distinguish mixed, normal and held groups, cancel, delete and undo', async t => {
  const { ids, connect } = await setup(t),
    request = await connect();
  const { bindBrowserFooter, highlightBrowserSelection, mountBrowserShell, createAppBrowser } = await ui();
  const { el } = mock(t),
    shell = {};
  mountBrowserShell(shell);
  assert.ok(shell.innerHTML.includes(mixed));
  let queued,
    undo,
    selected = [],
    refreshes = 0;
  const noop = async () => {},
    run = fn => (queued = Promise.resolve().then(fn));
  const browser = createAppBrowser({
    flags: { browserZone: 'main' },
    services: {
      el,
      request,
      studyRequest: request,
      trashRequest: request,
      save: noop,
      enqueue: run,
      message: () => {},
      ask: async () => true,
      recordUndo: x => (undo = x),
    },
    views: { workspaceEditor: { forgetDraft() {} }, tree: { refresh: noop, refreshOpenBranches: noop }, session: {} },
    refresh: { counts: noop, anchors: noop, relations: noop },
    actions: {},
    menus: {},
  });
  browser.hasConflict = () => false;
  const host = {
    element: el,
    selectedCards: () => selected,
    enabled: n => n.reviewEnabled,
    runAction: run,
    setRetention: browser.actions.setRetention,
    setEnabled: browser.actions.setEnabled,
    remove: browser.actions.remove,
    move: assert.fail,
    zone: 'main',
    title: el('title'),
    reload: async () => refreshes++,
  };
  bindBrowserFooter(host);
  const control = id => el('browser-' + id);
  const read = async (table = false) => {
    const rows = table
      ? (await request('catalog', { query: 'visible' })).items
      : (await request('catalogTree', { query: 'visible' })).flatMap(r => r.items);
    selected = rows.filter(n => ids.includes(n.id));
    host.nodes = new Map(selected.map(n => [n.id, n]));
    host.selectedIds = new Set(host.nodes.keys());
    highlightBrowserSelection(host);
    return selected;
  };
  const click = async id => {
    control(id).onclick();
    await queued;
  };
  const state = async () => Promise.all(ids.map(id => request('nodeStudy', { id })));
  const initial = await state();
  assert.equal((await read()).length, 3);
  assert.equal(control('retention-alert').hidden, true);
  assert.equal(control('retention').disabled, false);
  await request('setCardHold', { id: ids[0], hold: true });
  const before = await state();
  // A stale ordinary-only selection must also fail at commit time.
  await assert.rejects(click('retention'), e => e.message === mixed);
  for (const table of [false, true]) {
    await read(table);
    assert.equal(selected.filter(n => n.hold).length, 1);
    assert.equal(control('retention-alert').hidden, false);
    assert.equal(control('retention').disabled, false);
    assert.equal(control('retention').textContent, '取消留存判断');
    assert.equal(control('delete').disabled, false);
    for (const action of ['enabled', 'resume', 'move']) {
      assert.equal(control(action).disabled, true, action);
      const prev = queued;
      control(action).onclick();
      assert.equal(queued, prev);
    }
    // 依据 md/对齐/01-数据.md:162：桌面卡片浏览器不再提供局部导出按钮与动作。
    assert.equal(shell.innerHTML.includes('browser-export'), false);
    assert.equal('exportCards' in browser.actions, false);
  }
  assert.deepEqual(await state(), before);
  await click('retention');
  assert.deepEqual(await state(), initial);
  await undo.run(() => {});
  assert.deepEqual(await state(), before);
  await read();
  await click('delete');
  assert.equal((await read()).length, 0);
  await undo.run(() => {});
  assert.deepEqual(await state(), before);
  await request('setCardHold', { id: ids[0], hold: false });
  const priorRefreshes = refreshes;
  await read();
  await click('retention');
  assert.equal(refreshes, priorRefreshes + 1);
  assert.ok((await read()).every(n => n.hold));
  assert.equal(control('retention-alert').hidden, true);
  assert.equal(control('retention').textContent, '取消留存判断');
  assert.equal(control('delete').disabled, false);
  await click('retention');
  assert.deepEqual(await state(), initial);
  await undo.run(() => {});
  assert.ok((await read()).every(n => n.hold));
  await assert.rejects(request('removeSelection', { ids, roots: ids.slice(1) }));
  assert.equal((await read()).length, 3);
  await click('delete');
  assert.equal((await read()).length, 0);
  await undo.run(() => {});
  assert.equal((await read()).length, 3);
  assert.ok(selected.every(n => n.hold));
  assert.ok((await state()).every(n => !n.reviewEnabled && !n.pushEnabled));
  await click('retention');
  assert.deepEqual(await state(), initial);
});
test('R04 old focus, unqueue and undo cannot reintroduce held cards', async t => {
  const {
    db,
    study: s,
    ids: [topic, done, card],
  } = await setup(t);
  s.start(null, 'reading');
  const { sessionId, item } = s.focus(done, 'reading');
  s.grade({ sessionId, token: item.token, revision: item.revision, action: 'dismiss' });
  s.start(null, 'cards');
  s.setHoldBatch([topic, done, card], true);
  const dump = () =>
    JSON.stringify(
      ['reading_state', 'review_cards', 'study_operations', 'reading_log'].map(name =>
        db.query('SELECT * FROM ' + name + ' ORDER BY rowid').all(),
      ),
    );
  const before = dump();
  for (const [id, mode] of [
    [topic, 'reading'],
    [done, 'reading'],
    [card, 'cards'],
  ])
    assert.notEqual(s.focus(id, mode).item?.id, id);
  assert.throws(() => s.unqueue(topic), /留存/);
  assert.throws(() => s.undo(item.token), /留存/);
  assert.equal(dump(), before);
  s.setHoldBatch([topic, done, card], false);
  assert.equal(s.nodeState(done).dismissed, true);
  assert.equal(s.nodeState(card).reviewEnabled, true);
  assert.equal(s.nodeState(topic).pushEnabled, true);
});
