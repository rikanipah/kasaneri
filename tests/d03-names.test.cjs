const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, migrateNodePriorityV48 } = require('../dist/storage-test.cjs');

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'd03-title-'));
  let db = new Repository(dir);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  const reopen = () => {
    db.close();
    db = new Repository(dir);
    return db;
  };
  migrateNodePriorityV48(db);
  return { db: reopen(), reopen };
}

test('空白卡三个类型跨目录统一编号，删除和重命名补最小空号，补正文与答案不改名', t => {
  let { db, reopen } = fixture(t);
  const root = title => db.create({ kind: 'folder', title, parentId: null }).node.id;
  const a = root('空白卡片(1)'), b = root('目录二');
  const card = (parentId, kind, title, content) => db.create({ kind, title, parentId, content }).node;
  const first = card(a, 'topic');
  const second = card(b, 'material', '  ');
  const third = card(first.id, 'cloze');
  assert.deepEqual([first.title, second.title, third.title], ['空白卡片(1)', '空白卡片(2)', '空白卡片(3)']);
  const manual = card(a, 'cloze', '我的手动标题');
  for (const node of [third, manual]) {
    const edit = db.save({ id: node.id, revision: node.revision, content: '补上正文', answer: '补上答案' });
    assert.equal(db.getNode(node.id).title, node.title);
    db.save({ id: node.id, revision: edit.revision, content: '', answer: '' });
    assert.equal(db.getNode(node.id).title, node.title);
  }
  db.remove(second.id);
  assert.equal(card(a, 'cloze').title, '空白卡片(2)');
  db.rename(first.id, '另起名称');
  db = reopen();
  assert.equal(card(b, 'material').title, '空白卡片(1)');
  assert.equal(db.getNode(first.id).title, '另起名称');
  assert.equal(db.getNode(manual.id).title, manual.title);
  assert.equal(card(b, 'topic', '', '原文标题').title, '原文标题');
  assert.equal(card(b, 'cloze', '未命名检测卡').title, '未命名检测卡');
});

test('同批导入预留手动编号，类似名称不占位，按数值补号，事务失败不耗号', t => {
  const { db } = fixture(t);
  const node = (id, title, kind = 'topic') => ({
    id, title, kind, content: '', answer: '', position: 1,
    parentId: kind === 'folder' ? null : 'dir', sourceId: null, anchor: null,
  });
  const rows = [
    node('dir', '目录', 'folder'), node('blank', ''), node('manual', '空白卡片(1)'),
    node('other', '空白卡片(2x)'), node('pad', '空白卡片(02)'), node('more', '  '),
    node('big', '空白卡片(9999999999999999999999999999999)'),
  ];
  db.importData(rows, 'synthetic');
  assert.equal(db.getNode('blank').title, '空白卡片(2)');
  assert.equal(db.getNode('more').title, '空白卡片(3)');
  assert.equal(db.getNode('manual').title, '空白卡片(1)');
  const create = () => db.create({ kind: 'topic', parentId: 'dir' }).node;
  assert.throws(() => db.transaction(() => {
    assert.equal(create().title, '空白卡片(4)');
    throw Error('synthetic rollback');
  }), /synthetic rollback/);
  const cards = [];
  for (let n = 4; n <= 14; n++) {
    cards[n] = create();
    assert.equal(cards[n].title, '空白卡片(' + n + ')');
  }
  db.remove(cards[11].id);
  db.remove(cards[9].id);
  assert.equal(create().title, '空白卡片(9)');
  assert.equal(create().title, '空白卡片(11)');
});
