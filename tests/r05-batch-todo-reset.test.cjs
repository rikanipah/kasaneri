const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const { openLibraryV48, StudyService, DatabaseClient } = require('../dist/storage-test.cjs');

test('批量重置待办按卡去重，仅整批撤销，截断、混选和后续修改不产生部分写入', async () => {
  const root = mkdtempSync(join(tmpdir(), 'r05-batch-reset-'));
  let db, study, now = new Date(Date.now() + 86400000).setHours(12, 0, 0, 0);
  async function open() {
    db?.close();
    db = (await openLibraryV48(join(root, 'db'), join(root, 'backup'), now)).repository;
    study = await StudyService.create(db, () => now);
  }
  try {
    await open();
    const parentId = db.create({ kind: 'folder', title: '重置' }).node.id;
    await study.hierarchyChanged();
    function add(kind, priority) {
      const id = db.create({ parentId, kind, title: kind + priority, content: '题', answer: '答' }).node.id;
      study.register(id);
      study.setPriority(id, priority);
      return id;
    }
    const a = add('topic', 8), b = add('material', 0), c = add('cloze', 10);
    const ids = [a, b, c];
    study.gradeTreeReading({ id: a, action: 'read' });
    study.gradeTreeReading({ id: b, action: 'dismiss' });
    study.setEnabled(c, true);
    const held = add('topic', 4);
    study.setHold(held, true);
    const current = () => ids.map(id => ({
      priority: db.getNode(id).priority,
      reading: db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at FROM reading_state WHERE node_id=?').get(id),
      review: db.query('SELECT enabled,state,due_at,review_deck_id FROM review_cards WHERE node_id=?').get(id),
      origin: db.getSetting('todoOrigin:' + id),
    }));
    const logs = () => db.query('SELECT * FROM reading_log ORDER BY event_id').all();
    const entries = () => db.query(`SELECT node_id,reviewed_at,event_id,undone_at,after_state FROM study_operations
      WHERE session_id='sync-schedule-v1' AND json_extract(json_extract(after_state,'$.details'),'$.operation')='reset-todo'
      ORDER BY rowid`).all();
    const writes = () => db.query('SELECT total_changes() n').get().n;
    const operations = () => db.query('SELECT COUNT(*) n FROM study_operations').get().n;
    const original = current(), originalLogs = logs(), originalOperations = operations(), start = writes();
    assert.equal(originalLogs.length, 2);
    assert.throws(() => study.resetTodoBatch([a, held]), /请分开选择/);
    assert.throws(() => study.resetTodoBatch([held]), /取消留存判断/);
    assert.throws(() => study.resetTodoBatch([a, parentId]));
    assert.throws(() => study.resetTodoBatch([a, 'missing']));
    assert.throws(() => study.resetTodoBatch([]));
    assert.equal(writes(), start);
    db.query(`CREATE TEMP TRIGGER reject_second BEFORE UPDATE OF enabled ON reading_state
      WHEN OLD.enabled=0 AND NEW.enabled=1 BEGIN SELECT RAISE(ABORT,'reset-conflict'); END`).run();
    assert.throws(() => study.resetTodoBatch(ids), /reset-conflict/);
    db.query('DROP TRIGGER reject_second').run();
    assert.deepEqual(current(), original);
    assert.deepEqual(entries(), []);
    assert.equal(operations(), originalOperations);

    let perCardChecks = 0;
    assert.throws(() => study.resetTodoBatch(ids, committing => {
      assert.notEqual(committing, true, '首卡中止后不应进入提交检查');
      perCardChecks += 1;
      if (perCardChecks === 1) assert.equal(entries().length, 0, '首卡写入前须检查');
      if (perCardChecks === 2) {
        assert.equal(entries().length, 1, '首卡写入后须再次检查');
        assert.equal(entries()[0].node_id, ids[0]);
        assert.notDeepEqual(current(), original, '中止时首卡已写入');
        throw Error('reset-after-first');
      }
    }), /reset-after-first/);
    assert.equal(perCardChecks, 2);
    assert.deepEqual(current(), original);
    assert.deepEqual(logs(), originalLogs);
    assert.deepEqual(entries(), []);
    assert.equal(operations(), originalOperations);

    let commitChecks = 0;
    assert.throws(() => study.resetTodoBatch(ids, committing => {
      if (committing !== true) return;
      commitChecks += 1;
      assert.equal(entries().length, ids.length, '提交前检查须看到整批已写入');
      assert.equal(new Set(entries().map(row => JSON.parse(row.after_state).batch.id)).size, 1);
      throw Error('reset-before-commit');
    }), /reset-before-commit/);
    assert.equal(commitChecks, 1);
    assert.deepEqual(current(), original);
    assert.deepEqual(logs(), originalLogs);
    assert.deepEqual(entries(), []);
    assert.equal(operations(), originalOperations);

    now += 3600000;
    const checkSequence = [];
    const changes = study.resetTodoBatch([...ids, a], committing => {
      if (committing === true) {
        assert.equal(entries().length, ids.length, '提交前须看到全部重置记录');
        checkSequence.push('commit');
      } else {
        checkSequence.push('card');
      }
    });
    assert.deepEqual(checkSequence, ['card', 'card', 'card', 'commit']);
    assert.deepEqual(changes.map(x => x.id), ids);
    assert.deepEqual(current().map(x => [x.priority, x.reading.enabled, x.reading.reps]), [[8, 1, 0], [0, 1, 0], [10, 0, 0]]);
    assert.deepEqual(current()[2].review, original[2].review);
    const rows = entries();
    assert.deepEqual(rows.map(x => x.event_id), changes.map(x => x.eventId));
    const batch = JSON.parse(rows[0].after_state).batch;
    assert.ok(batch.id);
    assert.equal(batch.size, 3);
    for (const row of rows) {
      const data = JSON.parse(row.after_state);
      assert.equal(Object.hasOwn(data, 'priorPriority'), false);
      assert.deepEqual(data.batch, batch);
      assert.equal(JSON.parse(data.details).groupId, batch.id);
      assert.equal(row.reviewed_at, now);
      assert.equal(row.undone_at, null);
    }
    await open();
    const attempts = writes();
    assert.throws(() => study.restoreEnabledBatch(changes.slice(1)), e => e.conflictCount === 1);
    assert.equal(writes(), attempts);
    const reset = current();
    db.query(`CREATE TEMP TRIGGER reject_undo BEFORE UPDATE OF enabled ON reading_state
      WHEN OLD.enabled=1 AND NEW.enabled=0 BEGIN SELECT RAISE(ABORT,'undo-conflict'); END`).run();
    assert.throws(() => study.restoreEnabledBatch(changes), /undo-conflict/);
    db.query('DROP TRIGGER reject_undo').run();
    assert.deepEqual(current(), reset);
    assert.deepEqual(entries(), rows);
    now += 1000;
    study.restoreEnabledBatch([...changes].reverse());
    assert.deepEqual(current(), original);
    assert.deepEqual(logs(), originalLogs);
    assert.deepEqual(entries().map(x => x.undone_at), [now, now, now]);
    assert.throws(() => study.restoreEnabledBatch(changes), e => e.conflictCount === 3);
    const next = study.resetTodoBatch(ids);
    study.setPriority(a, 7);
    study.setPriority(c, 9);
    const changed = current(), count = writes();
    assert.throws(() => study.restoreEnabledBatch(next), e => e.conflictCount === 2);
    assert.equal(writes(), count);
    assert.deepEqual(current(), changed);
    assert.deepEqual(entries().slice(3).map(x => x.undone_at), [null, null, null]);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('Worker 重置待办兼容单张，批量请求一次还原且拒绝混合参数', async () => {
  const root = mkdtempSync(join(tmpdir(), 'r05-reset-worker-'));
  const worker = new Worker(resolve(__dirname, '../dist/worker.cjs'), {
    workerData: { libraryDir: join(root, 'db'), trashDir: join(root, 'trash'), locale: 'zh-CN' },
  });
  const client = new DatabaseClient(worker, () => {});
  try {
    await client.ready;
    const request = (name, body) => client.request(name, body);
    const parentId = (await request('create', { kind: 'folder', title: '待办' })).node.id;
    const ids = [];
    for (const priority of [2, 8]) {
      const { id } = (await request('create', { parentId, kind: 'topic', title: '题' + priority, content: '正文' })).node;
      await request('setPriority', { id, priority });
      ids.push(id);
    }
    const priorities = () => Promise.all(ids.map(async id => (await request('nodeStudy', { id })).priority));
    for (const invalid of [{ ids: [] }, { id: ids[0], ids }, { ids: [ids[0], ''] }, { ids: 'bad' }])
      await assert.rejects(request('resetTodoMemory', invalid));
    assert.deepEqual(await priorities(), [2, 8]);
    const snapshot = () => Promise.all(ids.map(id => request('nodeStudy', { id })));
    const beforeCancel = await snapshot();
    const cancelBuffer = new SharedArrayBuffer(4);
    const cancelFlag = new Int32Array(cancelBuffer);
    cancelFlag[0] = 1;
    assert.deepEqual(await request('resetTodoMemory', { ids, cancelBuffer }), []);
    assert.equal(Atomics.load(cancelFlag, 0), 1);
    assert.deepEqual(await priorities(), [2, 8]);
    assert.deepEqual(await snapshot(), beforeCancel, '取消后卡片状态须保持原状');
    const single = await request('resetTodoMemory', { id: ids[0] });
    assert.equal(single.id, ids[0]);
    assert.deepEqual(await priorities(), [2, 8]);
    await request('restoreStudyEnabledBatch', { changes: [single] });
    const retryBuffer = new SharedArrayBuffer(4);
    const retryFlag = new Int32Array(retryBuffer);
    assert.equal(Atomics.load(retryFlag, 0), 0);
    const changes = await request('resetTodoMemory', { ids, cancelBuffer: retryBuffer });
    assert.equal(Atomics.load(retryFlag, 0), 2, '成功后取消槽须从 0 置为 2');
    assert.deepEqual(changes.map(x => x.id), ids);
    assert.deepEqual(await priorities(), [2, 8]);
    await request('restoreStudyEnabledBatch', { changes });
    assert.deepEqual(await priorities(), [2, 8]);
  } finally {
    await client.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('批量重置只在成功后接回搜索框焦点，不抢新输入或其他控件的焦点', async t => {
  const { ui, mock } = require('./browser-shell.cjs');
  const { bindBrowserFooter } = await ui();
  const { el } = mock(t);
  const query = el('browser-query'), reset = el('browser-reset-todo');
  const doc = query.ownerDocument = { activeElement: query };
  reset.focus = () => { doc.activeElement = reset; };
  const nodes = ['a', 'b'].map(id => ({id, kind: 'topic'}));
  let task, mode;
  bindBrowserFooter({
    element: el, selectedCards: () => nodes, selectedIds: new Set(['a','b']),
    runAction: fn => { task = fn(); },
    async resetTodo(ids) {
      assert.deepEqual(ids, ['a','b']);
      if (mode === 'error') throw Error('interrupted');
      return mode !== 'cancel';
    },
    async reload() {
      if (mode === 'input') query.value = 'abc';
      if (mode === 'other') doc.activeElement = el('other');
    }
  });
  for (mode of ['cancel','error','input','other','success']) {
    doc.activeElement = query;
    query.value = 'a';
    reset.onclick();
    if (mode === 'error') await assert.rejects(task, /interrupted/);
    else await task;
    assert.equal(doc.activeElement, mode === 'success' ? reset : mode === 'other' ? el('other') : query);
    assert.equal(query.value, mode === 'input' ? 'abc' : 'a');
  }
});