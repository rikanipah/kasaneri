/** 跨队列回归：已升级资料库中的待办会话、制卡与撤销。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const fs = require('node:fs');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

async function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'todo-flow-'));
  const now = +new Date(2026, 0, 4, 4);
  const db = (await openLibraryV48(join(root, 'lib'), join(root, 'backup'), now)).repository;
  t.after(() => {
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const s = await StudyService.create(db, () => now);
  const folder = db.create({ kind: 'folder', title: 'main' }).node.id;
  const other = db.create({ kind: 'folder', title: 'other' }).node.id;
  await s.hierarchyChanged();
  const add = (title, kind = 'topic', parentId = folder) => {
    const id = db.create({ parentId, kind, title }).node.id;
    s.register(id);
    return id;
  };
  const push = (snap, action) =>
    s.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, action });
  const undo = id =>
    db.transaction(() => {
      db.undoCreation(id);
      s.undoDirectExcerpt(id);
    });
  const state = id => db.query('SELECT * FROM reading_state WHERE node_id=?').get(id);
  return { db, s, folder, other, add, push, undo, state, now };
}

test('旧会话的置尾撤销不能抢回另一目录或同卡新会话的当前卡', async t => {
  const { db, s, folder, other, add, push, state } = await fixture(t);
  const a = add('A', 'cloze'),
    b = add('B'),
    c = add('C', 'topic', other);
  s.setEnabled(a, true);
  s.setEnabled(a, false);
  const before = state(a);
  const counts = Object.fromEntries(
    ['reading_log', 'review_log', 'memory_events'].map(table => [
      table,
      db.query('SELECT count(*) n FROM ' + table).get().n,
    ]),
  );
  const old = s.startDeck(folder, 'reading');
  assert.equal(old.item.id, a);
  assert.equal(push(old, 'soon').item.id, b);
  const outside = s.startDeck(other, 'reading');
  assert.equal(outside.item.id, c);
  assert.throws(() => s.unqueue(a, old.sessionId), /会话已改变|排程已变化/);
  assert.equal(s.refreshIfActive(outside.sessionId).item.token, outside.item.token);
  const fresh = s.startDeck(folder, 'reading');
  const after = push(fresh, 'soon');
  assert.throws(() => s.unqueue(a, old.sessionId), /会话已改变|排程已变化/);
  assert.equal(s.refreshIfActive(fresh.sessionId).item.token, after.item.token);
  assert.equal(s.unqueue(a, fresh.sessionId).item.id, a);
  assert.throws(() => s.unqueue(a, fresh.sessionId), /会话已改变|排程已变化/);
  assert.deepEqual(state(a), before);
  for (const table of ['reading_log', 'review_log', 'memory_events'])
    assert.equal(db.query('SELECT count(*) n FROM ' + table).get().n, counts[table]);
});

test('入复习后不再恢复旧待办，重新开始仍按优先度与暂停身份排序', async t => {
  const { s, folder, add, push } = await fixture(t);
  const a = add('A', 'cloze'),
    b = add('B', 'cloze'),
    c = add('C');
  s.setEnabled(a, true);
  s.setEnabled(a, false);
  const first = s.startDeck(folder, 'reading');
  assert.equal(first.item.id, a);
  assert.equal(push(first, 'soon').item.id, b);
  s.setEnabled(a, true);
  assert.throws(() => s.unqueue(a, first.sessionId), /会话已改变|排程已变化/);
  s.setPriority(c, 10);
  assert.equal(s.startDeck(folder, 'reading').item.id, c);
});

test('同周期追加制卡阻止越序恢复，逆序撤销后恢复完成状态，主动删除保留制卡事实', async t => {
  const { db, s, add, undo, state } = await fixture(t);
  const source = add('B');
  s.gradeTreeReading({ id: source, action: 'dismiss' });
  const create = title => {
    const id = add(title, 'material', source);
    s.recordDirectExcerpt(source, id);
    return id;
  };
  const first = create('C'),
    pending = state(source),
    second = create('D');
  assert.deepEqual(state(source), pending);
  assert.throws(() => undo(first), /撤销/);
  assert.ok(db.getNode(first));
  assert.deepEqual(state(source), pending);
  undo(second);
  undo(first);
  assert.equal(s.nodeState(source).dismissed, true);
  const x = create('X'),
    y = create('Y');
  db.remove(y);
  assert.throws(() => undo(x), /撤销/);
  assert.equal(s.nodeState(source).pushEnabled, true);
  assert.equal(db.query('SELECT count(*) n FROM reading_log').get().n, 1);
});

test('制卡等待沿用本次新卡参数，追加不顺延，读完和稍后仍各自独立', async t => {
  const { s, add, state, now } = await fixture(t);
  const cfg = s.config();
  const save = readingPendingDays =>
    s.saveConfig({
      settings: { ...cfg.settings, readingPendingDays, readingInitialDays: 4, readingLaterDays: 2 },
      shortcuts: cfg.shortcuts,
    });
  const day = 86400000;
  const a = add('old');
  await save(3);
  const b = add('B'),
    c = add('C');
  await save(7);
  const d = add('D');
  for (const [id, days] of [
    [a, 1],
    [b, 3],
    [c, 3],
    [d, 7],
  ]) {
    s.recordDirectExcerpt(id, add('child', 'material', id));
    assert.equal(state(id).due_at, now + days * day);
    assert.equal(state(id).interval_ms, days * day);
  }
  s.gradeTreeReading({ id: b, action: 'read' });
  s.gradeTreeReading({ id: c, action: 'later' });
  assert.equal(state(b).due_at, now + 4 * day);
  assert.equal(state(c).due_at, now + 2 * day);
});
