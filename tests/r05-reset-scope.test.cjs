const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, cpSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService, collectClearMarkers, applyClearMarkers } = require('../dist/storage-test.cjs');

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'reset-scope-'));
  let db, study, parentId;
  const now = new Date(Date.now() + 86400000).setHours(12, 0, 0, 0);
  function close() { db?.close(); db = null; }
  async function open(name = 'main') {
    close();
    db = (await openLibraryV48(join(root, name), join(root, 'backup'), now)).repository;
    study = await StudyService.create(db, () => now);
    return { db, study };
  }
  t.after(() => { close(); rmSync(root, { recursive: true, force: true }); });
  await open();
  parentId = db.create({ kind: 'folder', title: '范围' }).node.id;
  await study.hierarchyChanged();
  function add(title, kind = 'cloze', parent = parentId) {
    const id = db.create({ parentId: parent, kind, title, content: '正文', answer: kind === 'cloze' ? '答案' : '' }).node.id;
    study.register(id);
    return id;
  }
  function copy(name) {
    close();
    cpSync(join(root, 'main'), join(root, name), { recursive: true });
  }
  return { db, study, open, add, copy, now };
}

test('仅清除算法数据取消待办暂停排序身份，同时解除两队列残留搁置限制', async t => {
  const f = await setup(t);
  const { db, study, add, now } = f;
  const deck = db.zones.createContainer('review', '专用牌组');
  await study.hierarchyChanged();
  const id = add('暂停');
  db.zones.moveCards('review', [id], deck);
  study.setEnabled(id, true);
  const { item, sessionId } = study.start(null, 'cards');
  assert.equal(item.id, id);
  study.grade({ sessionId, token: item.token, revision: item.revision, rating: 4 });
  study.stop('cards');
  study.setEnabled(id, false);
  const candidate = repo => [...repo.reading.iterateQueueByPriority(null, now)].find(x => x.id === id);
  study.resetTodo(id);
  assert.equal(study.previewEnrollment([id]).needChoice, 1);
  assert.equal(candidate(db).paused, 1);
  study.resetMemory(id);
  assert.equal(study.previewEnrollment([id]).needChoice, 0);
  assert.equal(candidate(db).paused, 1);
  study.bury(id, 'reading');
  assert.equal(candidate(db), undefined);
  study.clearMemoryHistory(id);
  assert.equal(candidate(db).paused, 0);
  assert.equal(db.getSetting('todoOrigin:' + id).paused, false);
  const again = await f.open();
  assert.equal(candidate(again.db).paused, 0);
  const r = again.db.query('SELECT enabled,buried_until,review_deck_id FROM review_cards WHERE node_id=?').get(id);
  assert.deepEqual([r.enabled, r.buried_until, r.review_deck_id], [0, 0, deck]);
  assert.equal(again.study.previewEnrollment([id]).needChoice, 0);
});

test('清除只注销该来源的旧制卡撤销凭据，保留其他卡及清除后新制卡的撤销能力', async t => {
  const { db, study, add } = await setup(t);
  const source = add('来源'), other = add('对照');
  function excerpt(id, title) {
    const child = add(title, 'topic', id);
    study.recordDirectExcerpt(id, child);
    return child;
  }
  const undo = id => db.transaction(() => { db.undoCreation(id); study.undoDirectExcerpt(id); });
  const key = id => db.getSetting('creationUndoReading:' + id);
  const first = excerpt(source, '首张'), second = excerpt(source, '追加'), untouched = excerpt(other, '其他');
  const control = key(untouched);
  assert.ok(key(first).before && control.before);
  assert.equal(key(second).first, first);
  study.clearMemoryHistory(source);
  for (const id of [first, second]) {
    assert.deepEqual(key(id), { cleared: true });
    assert.throws(() => undo(id), /已清除/);
    assert.ok(db.getNode(id));
  }
  assert.deepEqual(key(untouched), control);
  const fresh = excerpt(source, '清除后');
  undo(fresh);
  undo(untouched);
  for (const id of [fresh, untouched]) assert.ok(!db.getNode(id));
});

test('重置保留原始评分；清除仅限明确归属本卡的评分，异端评分或操作不同则挂起', async t => {
  const f = await setup(t);
  const { db, study, add } = f;
  const id = add('本卡'), other = add('别卡');
  const raw = repo => repo.query('SELECT * FROM hist.anki_review_log ORDER BY review_id').all();
  for (const [i, owner] of [id, other, null].entries())
    db.query("INSERT INTO hist.anki_review_log VALUES('shared',?,'same',?,123,?)")
      .run(String(i), owner, JSON.stringify({ ease: i + 1 }));
  const original = raw(db);
  study.resetTodo(id);
  study.resetMemory(id);
  assert.deepEqual(raw(db), original);
  study.setPriority(id, 9);
  study.recordDirectExcerpt(id, add('摘录', 'material', id));
  for (const name of ['same', 'different', 'additional']) f.copy(name);
  const local = await f.open();
  local.study.clearMemoryHistory(id);
  const markers = collectClearMarkers(local.db);
  assert.equal(markers.length, 1);
  assert.deepEqual(raw(local.db), original.slice(1));
  const same = await f.open('same');
  assert.equal(applyClearMarkers(same.db, markers).applied, 1);
  assert.deepEqual(raw(same.db), original.slice(1));
  for (const name of ['different', 'additional']) {
    const receiver = await f.open(name);
    if (name === 'different')
      receiver.db.query('UPDATE hist.anki_review_log SET raw=? WHERE node_id=?').run('{"ease":4}', id);
    else {
      receiver.study.setPriority(id, 2);
      receiver.study.setPriority(id, 9);
    }
    const before = raw(receiver.db);
    assert.equal(applyClearMarkers(receiver.db, markers).deferred, 1);
    assert.deepEqual(raw(receiver.db), before);
    assert.equal(receiver.db.getNode(id).priority, 9);
  }
});
