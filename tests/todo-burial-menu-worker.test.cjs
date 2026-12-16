// 真实菜单回调经 DatabaseClient 送入 Worker，窗口外壳使用轻量替身。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { ui, mock } = require('./browser-shell.cjs');
const { openLibraryV48, StudyService, DatabaseClient } = require('../dist/storage-test.cjs');

test('待办树及浏览卡片右键经 Worker 搁置、取消与连续撤销，三种卡均保留原排程', async t => {
  const root = mkdtempSync(join(tmpdir(), 'todo-menu-'));
  const libraryDir = join(root, 'db');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  const open = async () => (await openLibraryV48(libraryDir, join(root, 'backup'), Date.now())).repository;
  const db = await open();
  const schedule = (repo, id) => ({ ...repo.query(
    'SELECT enabled, due_at, interval_ms, reps, last_read_at, buried_until FROM reading_state WHERE node_id=?',
  ).get(id) });
  const cards = [];
  try {
    const study = await StudyService.create(db, Date.now);
    const parentId = db.ensureDefaultFolder();
    for (const kind of ['topic', 'material', 'cloze']) {
      const card = db.create({ parentId, kind, title: kind, content: 'Q', answer: 'A' }).node;
      study.register(card.id);
      study.gradeTreeReading({ id: card.id, action: 'later' });
      cards.push({ card, before: schedule(db, card.id) });
    }
  } finally { db.close(); }

  const { showContextMenu } = await ui();
  const { el } = mock(t);
  const client = new DatabaseClient(new Worker(join(__dirname, '../dist/worker.cjs'), {
    workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
  }), () => {});
  const request = client.request.bind(client), noop = async () => {};
  const undos = [];
  let task, current, menuRead;
  const deps = {
    services: {
      save: noop, message: assert.fail, enqueue: fn => task = fn(), recordUndo: entry => undos.push(entry),
      studyRequest(action, input) {
        assert.ok(['nodeStudy', 'setTodoBuried'].includes(action), action);
        const result = request(action, input);
        if (action === 'nodeStudy') menuRead = result;
        return result;
      },
    },
    refresh: { counts: noop, patchCardFlags: (id, flags) => { current = { id, flags }; }, applyCardBadge() {} },
    views: { currentCardId: () => current.id, tree: { selectedForMove: () => [] }, session: {}, browser: { visible: false } },
    actions: { loadLaunch: noop, prerequisiteItems: () => [] }, nodes: {},
  };
  try {
    await client.ready;
    for (const { card } of cards) {
      current = { id: card.id };
      const check = async buried => {
        const flags = await request('nodeStudy', { id: card.id });
        assert.equal(current.flags.buriedTodo, buried);
        assert.deepEqual([flags.buriedTodo, flags.pushEnabled, flags.reviewEnabled], [buried, true, false]);
      };
      for (const browser of [false, true]) {
        showContextMenu(deps, card, { clientX: 0, clientY: 0 }, browser);
        await menuRead;
        const button = el('context-menu').children.find(b => b.dataset.action === '搁置／取消搁置');
        assert.equal(button.disabled, false);
        assert.equal(button.textContent, browser ? '取消搁置' : '搁置');
        button.onclick();
        await task;
        await check(!browser);
      }
      assert.equal(undos.length, 2);
      for (const buried of [true, false]) {
        const entry = undos.pop();
        assert.equal(entry.cardId, card.id);
        let applied = 0;
        await entry.run(() => applied++);
        assert.equal(applied, 1);
        await check(buried);
      }
    }
  } finally { await client.close(); }

  const reopened = await open();
  try {
    for (const { card, before } of cards) assert.deepEqual(schedule(reopened, card.id), before);
  } finally { reopened.close(); }
});
