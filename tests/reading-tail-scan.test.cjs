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

test('04-01 跨学习日、额度耗尽、全搁置与撤销置后失效拦截，额度耗尽长队列仅扫描一次候选', async t => {
  const { db, study, folder, add, submit, tail, clock, scans } = await fixture(t);
  const cfg = study.config();
  await study.saveConfig({ ...cfg, settings: { ...cfg.settings, readingPerDay: 1 } });

  const ids = [];
  for (let i = 0; i < 30; i++) ids.push(add(`C${i}`, 10 - (i % 10)));

  // 1) 启动并置尾首卡，然后评价下一张耗尽当日额度（1 张）
  let snap = study.startDeck(folder, 'reading');
  const firstId = snap.item.id;
  snap = tail(snap);
  const secondId = snap.item.id;
  const exhausted = submit(snap, 'read');
  assert.equal(exhausted.item, null);

  // 2) 额度耗尽时撤销置后（unqueue）：因额度已耗尽必须拒绝
  assert.throws(() => study.unqueue(firstId, exhausted.sessionId), /排程已变化|无法撤销/);

  // 3) 额度耗尽时刷新长队列：只向 candidates 拉取 1 次（不得二次重复扫描 29 张无效候选）
  const beforeScanCount = scans.length;
  const refreshed = study.refresh('reading');
  assert.equal(refreshed.item, null);
  assert.equal(scans.length - beforeScanCount, 1, '额度耗尽时 next 不得二次重复拉取同一批候选');

  // 4) 跨到下一学习日：额度重置，先将全部卡搁置确认全搁置返回 null，再解除单卡并验证刚到期可推出
  clock.now += 86400000;
  for (const id of ids) db.query('UPDATE reading_state SET buried_until=? WHERE node_id=?').run(clock.now + 3600000, id);
  study.invalidate();
  assert.equal(study.refresh('reading').item, null);

  const target = ids[5];
  db.query('UPDATE reading_state SET buried_until=0, due_at=? WHERE node_id=?').run(clock.now, target);
  study.invalidate();
  const nextDaySnap = study.refresh('reading');
  assert.equal(nextDaySnap.item.id, target);

  // 5) 置尾后被外部搁置，再执行 unqueue 必须拒绝
  const other = ids[6];
  db.query('UPDATE reading_state SET buried_until=0, due_at=? WHERE node_id=?').run(clock.now, other);
  study.invalidate();
  const afterTail = tail(nextDaySnap);
  assert.equal(afterTail.item.id, other);
  db.query('UPDATE reading_state SET buried_until=? WHERE node_id=?').run(clock.now + 3600000, target);
  assert.throws(() => study.unqueue(target, afterTail.sessionId), /排程已变化|无法撤销/);
});
