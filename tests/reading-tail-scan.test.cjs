const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

async function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'tail-scan-'));
  const clock = { now: +new Date(2026, 0, 4, 4) };
  const db = (await openLibraryV48(join(root, 'lib'), join(root, 'backup'), clock.now)).repository;
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const study = await StudyService.create(db, () => clock.now);
  const folder = db.create({ kind: 'folder', title: '待办' }).node.id;
  await study.hierarchyChanged();
  const add = (title, priority) => {
    const id = db.create({ parentId: folder, kind: 'topic', title }).node.id;
    study.register(id);
    study.setPriority(id, priority);
    return id;
  };
  const submit = (snap, action, position) =>
    study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action, position });
  const scans = [];
  const iterate = db.reading.iterateQueueByPriority.bind(db.reading);
  t.mock.method(db.reading, 'iterateQueueByPriority', function* (...args) {
    const ids = [];
    scans.push(ids);
    for (const row of iterate(...args)) {
      ids.push(row.id);
      yield row;
    }
  });
  const tail = (snap, position) => {
    const count = scans.length;
    const next = submit(snap, 'soon', position);
    const [probe, ranked] = scans.slice(count);
    if (next.item.token === snap.item.token) {
      assert.equal(scans.length - count, 1);
    } else {
      assert.equal(scans.length - count, 2);
      assert.ok(probe.length <= 2);
      assert.notEqual(probe.at(-1), snap.item.id);
      assert.ok(ranked.includes(next.item.id));
    }
    return next;
  };
  return { db, study, folder, add, submit, tail, clock, scans };
}

test('置尾探测遇到可用其他卡即停止，保留循环先后，新到期项优先于整个队尾，撤销使替换凭据失效', async t => {
  const { study, folder, add, tail, submit } = await fixture(t);
  const a = add('A', 10);
  let snap = study.startDeck(folder, 'reading');
  assert.equal(tail(snap).item.token, snap.item.token);
  const b = add('B', 8), c = add('C', 4);
  for (const id of [b, c, a, b]) {
    snap = tail(snap);
    assert.equal(snap.item.id, id);
  }
  const d = add('D', 1);
  const next = tail(snap);
  assert.equal(next.item.id, d);
  assert.equal(study.unqueue(b, snap.sessionId).item.id, b);
  assert.throws(() => submit(next, 'read'));
});

test('置尾写入位置失败时保留原令牌和队尾，重试按原顺序出卡且不记评价', async t => {
  const { db, study, folder, add, tail, submit } = await fixture(t);
  const a = add('A', 10), b = add('B', 8), c = add('C', 6);
  const snap = tail(study.startDeck(folder, 'reading'));
  assert.equal(snap.item.id, b);
  db.db.exec("CREATE TEMP TRIGGER stop_tail BEFORE UPDATE OF reading_position ON reading_state BEGIN SELECT RAISE(ABORT,'stop tail'); END");
  assert.throws(() => submit(snap, 'soon', 42), /stop tail/);
  db.db.exec('DROP TRIGGER stop_tail');
  assert.equal(study.snapshot('reading').item.token, snap.item.token);
  const next = tail(snap, 42);
  assert.equal(next.item.id, c);
  assert.equal(tail(next).item.id, a);
  assert.equal(db.query('SELECT reading_position FROM reading_state WHERE node_id=?').get(b).reading_position, 42);
  assert.equal(db.query('SELECT count(*) n FROM reading_log').get().n, 0);
});

test('置尾探测后新到期的高优先卡在正式排序时参与，重复提交不再扫描', async t => {
  const { db, study, folder, add, tail, submit, clock, scans } = await fixture(t);
  const a = add('A', 9);
  add('B', 2);
  const c = add('C', 10);
  db.query('UPDATE reading_state SET due_at=? WHERE node_id=?').run(clock.now + 1, c);
  study.invalidate();
  const snap = study.startDeck(folder, 'reading');
  assert.equal(snap.item.id, a);
  const transaction = db.transaction.bind(db);
  const hook = t.mock.method(db, 'transaction', (...args) => {
    clock.now++;
    return transaction(...args);
  });
  const next = tail(snap);
  hook.mock.restore();
  assert.equal(next.item.id, c);
  const count = scans.length;
  assert.equal(submit(snap, 'soon').item.token, next.item.token);
  assert.equal(scans.length, count);
});

test('置尾不消费剩余额度，正常评价后按当日上限停止', async t => {
  const { study, folder, add, tail, submit } = await fixture(t);
  const cfg = study.config();
  await study.saveConfig({ ...cfg, settings: { ...cfg.settings, readingPerDay: 1 } });
  add('A', 10);
  const b = add('B', 8);
  add('C', 4);
  const snap = study.startDeck(folder, 'reading');
  const next = tail(snap);
  assert.equal(next.item.id, b);
  assert.equal(next.counts.readingDue, 1);
  const end = submit(next, 'read');
  assert.equal(end.item, null);
  assert.equal(end.counts.readingDue, 0);
});
test('预检退出即释放游标，另一连接改优先度后本次正式选卡获取新顺序', async t => {
  const { DatabaseSync } = require('node:sqlite');
  const { db, study, folder, add, tail } = await fixture(t);
  const a = add('A', 10);
  add('B', 8);
  const c = add('C', 1);
  const snap = study.startDeck(folder, 'reading');
  assert.equal(snap.item.id, a);
  const other = new DatabaseSync(db.query("SELECT file FROM pragma_database_list WHERE name='main'").get().file);
  const transaction = db.transaction.bind(db);
  const hook = t.mock.method(db, 'transaction', (...args) => {
    other.prepare('UPDATE nodes SET priority=9 WHERE id=?').run(c);
    return transaction(...args);
  });
  try {
    assert.equal(tail(snap).item.id, c);
    assert.ok(hook.mock.callCount());
  } finally {
    hook.mock.restore();
    other.close();
  }
});
