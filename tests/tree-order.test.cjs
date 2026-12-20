/** 四棵树排序所需的时间与手动位置来自现有数据，读取不得改写排程或关系。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService, CardRelations, DirectoryProjection } = require('../dist/storage-test.cjs');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-tree-sort-'));
  const db = new Repository(join(root, 'library'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const folder = db.ensureDefaultFolder();
  const card = (title, time, parentId = folder, kind = 'topic') => {
    const node = db.create({ title, parentId, kind, content: title, answer: 'answer' }).node;
    db.query('UPDATE nodes SET created_at=? WHERE id=?').run(new Date(time).toISOString(), node.id);
    return node.id;
  };
  return { db, folder, card };
}

test('待办分支按最新创建时间上推，移动老卡不刷新，跨页与折叠一致', t => {
  const { db, card, folder } = fixture(t);
  const first = card('Alpha', 101);
  const second = card('Beta', 200);
  const inner = card('Inner', 110, first);
  const old = card('Old', 10);
  db.move(old, inner, undefined, undefined, true);
  const tree = new DirectoryProjection(db);
  const stamp = id => tree.children({ parentId: folder }).items.find(row => row.id === id).branchTime;
  assert.equal(stamp(first), 110);
  assert.equal(stamp(second), 200);
  const newest = card('Newest', 300, inner, 'cloze');
  assert.equal(stamp(first), 300);
  db.save({ id: old, revision: 0, content: 'edited', answer: 'answer' });
  assert.equal(stamp(first), 300);
  db.move(newest, folder);
  assert.equal(stamp(first), 110);
  assert.equal(stamp(newest), 300);
});

test('体系和复习分支的创建时间、手动位置和到期时间只用于列表和展开全部，路径仍只含结构', async t => {
  const { db, card, folder } = fixture(t);
  const system = db.zones.createContainer('system', 'System');
  const deck = db.zones.createContainer('review', 'Review');
  const a = card('A', 111, folder, 'material');
  const b = card('B', 222, folder, 'material');
  const c = card('C', 333, folder, 'cloze');
  const study = await StudyService.create(db);
  study.setEnabled(c, true);
  db.zones.moveCards('system', [a, b], system);
  db.zones.moveCards('system', [b], system, a, false);
  db.zones.moveCards('review', [c], deck);
  db.query('UPDATE review_cards SET due_at=? WHERE node_id=?').run(1234567, c);
  for (const [zone, parent, id, created] of [['system', system, b, 222], ['review', deck, c, 333]]) {
    const page = db.zones.children(zone, parent).items;
    const row = page.find(item => item.id === id);
    assert.equal(row.createdTime, created);
    assert.equal(row.dueAt, zone === 'review' ? 1234567 : null);
    const { createdTime, dueAt, ...structure } = row;
    assert.deepEqual(db.zones.path(zone, id).at(-1), structure);
    assert.deepEqual(db.zones.branches(zone).find(group => group.parentId === parent).items, page);
    if (zone === 'system') assert.deepEqual(page.map(item => item.id), [b, a]);
  }
});

test('记忆树直属按创建时间，先修和关联取本次建立时间，重复记录不提前', async t => {
  const { db, card, folder } = fixture(t);
  const center = card('Center', 100, folder, 'cloze');
  const child = card('Child', 50, center);
  const target = card('Target', 200, folder, 'cloze');
  const prerequisite = card('Prerequisite', 300, folder, 'cloze');
  const study = await StudyService.create(db);
  const relations = new CardRelations(db);
  relations.addRelated(center, target);
  study.setPrerequisite({ id: center, prerequisiteId: prerequisite, mode: 'require', expected: null });
  const time = (branch, id) => relations.tree(center, branch).rows.find(row => row.id === id).relationTime;
  assert.equal(time('memory', child), 50);
  for (const [branch, id, scope] of [['related', target, 'relation'], ['prerequisite', prerequisite, 'prerequisite']]) {
    const row = db.query('SELECT * FROM memory_events WHERE scope=? AND state=? ORDER BY updated_at DESC LIMIT 1').get(scope, 'on');
    assert.equal(time(branch, id), row.updated_at);
    const insert = db.query('INSERT INTO memory_events(event_id,scope,a_id,b_id,state,payload,updated_at,created_at) VALUES(?,?,?,?,?,?,?,?)');
    const add = (state, delta) => insert.run(scope + delta, scope, row.a_id, row.b_id, state, row.payload, row.updated_at + delta, row.created_at + delta);
    add('on', 1);
    assert.equal(time(branch, id), row.updated_at);
    add('off', 2);
    add('on', 3);
    assert.equal(time(branch, id), row.updated_at + 3);
    assert.equal(relations.tree(id, branch).rows.find(item => item.id === center).relationTime, row.updated_at + 3);
  }
});
