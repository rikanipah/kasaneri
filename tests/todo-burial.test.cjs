const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { Worker } = require('node:worker_threads');
const { openLibraryV48, StudyService, DatabaseClient } = require('../dist/storage-test.cjs');

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'todo-burial-'));
  const libraryDir = join(root, 'library');
  let now = +new Date(2026, 0, 5, 12);
  const { repository: db } = await openLibraryV48(libraryDir, join(root, 'backup'), now);
  let closed = false;
  function close() {
    if (!closed) db.close();
    closed = true;
  }
  t.after(() => {
    close();
    rmSync(root, { recursive: true, force: true });
  });
  const s = await StudyService.create(db, () => now);
  const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
  await s.hierarchyChanged();
  function make(title, kind = 'topic') {
    const { id } = db.create({ parentId, kind, title, content: '题', answer: kind === 'cloze' ? '答' : '' }).node;
    s.register(id);
    return id;
  }
  const row = id => ({ ...db.query('SELECT enabled,due_at,interval_ms,reps,last_read_at,buried_until FROM reading_state WHERE node_id=?').get(id) });
  return { s, db, make, row, close, libraryDir, advance: ms => (now += ms) };
}

test('待办搁置与取消逆序撤销，保持原截止时刻、排程和评价', async t => {
  const { s, make, row, advance, db } = await fixture(t);
  const id = make('一', 'material'), other = make('二');
  const read = s.gradeTreeReading({ id, action: 'read' });
  const original = row(id);
  const first = s.setTodoBuried(id, true).eventId;
  const until = row(id).buried_until;
  assert.ok(until > advance(60000));
  assert.deepEqual(row(id), { ...original, buried_until: until });
  assert.equal(s.nodeState(id).buriedTodo, true);
  assert.throws(() => s.setTodoBuried(id, true));
  const second = s.setTodoBuried(id, false).eventId;
  assert.notEqual(first, second);
  assert.throws(() => s.setTodoBuried(other, true, second));
  assert.throws(() => s.setTodoBuried(id, true, first));
  advance(60000);
  s.setTodoBuried(id, true, second);
  assert.equal(row(id).buried_until, until);
  s.setTodoBuried(id, false, first);
  assert.deepEqual(row(id), original);
  assert.throws(() => s.setTodoBuried(id, true, second));
  assert.equal(db.query('SELECT undone_at FROM reading_log WHERE event_id=?').get(read).undone_at, null);
});

test('拒绝跨日恢复、旧停推入口及完成、留存、复习卡操作', async t => {
  const { s, make, row, advance } = await fixture(t);
  const id = make('一'), held = make('留存'), done = make('完成'), review = make('复习', 'cloze');
  s.setHold(held, true);
  s.gradeTreeReading({ id: done, action: 'dismiss' });
  if (!s.nodeState(review).reviewEnabled) s.setEnabled(review, true);
  for (const target of [held, done, review]) {
    const original = row(target);
    assert.throws(() => s.setTodoBuried(target, true));
    assert.deepEqual(row(target), original);
  }
  assert.throws(() => s.setPushEnabled(id, false));
  s.setTodoBuried(id, true);
  const second = s.setTodoBuried(id, false).eventId;
  advance(86400000);
  assert.throws(() => s.setTodoBuried(id, true, second));
  assert.equal(row(id).buried_until, 0);
  assert.equal(row(id).enabled, 1);
});

test('Worker 重开合成库后接受正确事件并拒绝错误参数与重复撤销', async t => {
  const { make, close, libraryDir } = await fixture(t);
  const id = make('待办');
  close();
  const client = new DatabaseClient(new Worker(resolve('dist/worker.cjs'), {
    workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
  }), () => {});
  try {
    await client.ready;
    const request = data => client.request('setTodoBuried', { id, ...data });
    await assert.rejects(request({ buried: 'true' }));
    await assert.rejects(client.request('setPushEnabled', { id, enabled: false }));
    const { eventId } = await request({ buried: true });
    assert.ok(eventId);
    await request({ buried: false, undoEventId: eventId });
    await assert.rejects(request({ buried: false, undoEventId: eventId }));
  } finally {
    await client.close();
  }
});
