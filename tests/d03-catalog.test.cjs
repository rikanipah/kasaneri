/** 浏览器必须依据真实排程显示状态，即使历史库留有过时的内容标记。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService, CardCatalog } = require('../dist/storage-test.cjs');

test('空白及单侧检测卡按真实状态搜索，列表和目录树结果相同', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'catalog-blank-'));
  const db = new Repository(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const now = Date.now() + 60000;
  const service = await StudyService.create(db, () => now);
  const catalog = new CardCatalog(db, () => now);
  const parentId = db.create({ kind: 'folder', title: '目录' }).node.id;
  await service.hierarchyChanged();
  const { id } = db.create({ kind: 'cloze', parentId, title: '手动标题' }).node;
  service.register(id);
  function check(query, state, due) {
    const filter = { query, status: state, sort: 'state', folderId: parentId };
    const { items } = catalog.list(filter);
    assert.deepEqual(items.map(row => row.id), [id]);
    assert.equal(items[0].state, state);
    assert.equal(items[0].title, '手动标题');
    assert.ok(items[0].reviewReady);
    if (due !== undefined) assert.equal(items[0].dueAt, due);
    const nodes = catalog.tree(filter).flatMap(branch => branch.items);
    assert.deepEqual(nodes.map(node => node.id), [id]);
    assert.ok(nodes[0].reviewReady);
    assert.equal(catalog.list({ status: 'empty' }).total, 0);
  }
  const markLegacy = () => db.query('UPDATE nodes SET study_ready=0,push_ready=0 WHERE id=?').run(id);
  const push = db.query('SELECT due_at FROM reading_state WHERE node_id=?').get(id);
  markLegacy();
  check('手动标题', 'push', push.due_at);
  service.bury(id);
  check('手动标题', 'buried');
  service.unbury(id);
  service.setEnabled(id, true);
  const review = db.query('SELECT due_at FROM review_cards WHERE node_id=?').get(id);
  for (const [content, answer] of [['仅有题目', ''], ['', '仅有答案'], ['完整题目', '完整答案'], ['', '']]) {
    db.save({ id, revision: db.getNode(id).revision, content, answer });
    markLegacy();
    check(content || answer || '手动标题', 'new', review.due_at);
    assert.deepEqual(catalog.list({ status: 'due' }).items.map(item => item.id), [id]);
  }
  assert.equal(catalog.list({ query: '完整答案' }).total, 0);
  service.setHold(id, true);
  check('手动标题', 'hold');
  assert.equal(catalog.list({ status: 'new' }).total, 0);
  assert.equal(catalog.list({ query: '目录' }).total, 0);
});

test('浏览单选和批量加入复习不受旧内容标记限制，目录、删除和留存判断仍阻断', () => {
  const { outputFiles } = require('esbuild').buildSync({
    entryPoints: [join(__dirname, '../src/ui/browser/browser-layout.ts')],
    bundle: true, platform: 'node', format: 'cjs', write: false,
  });
  const target = {};
  require('node:vm').runInNewContext(outputFiles[0].text, {
    module: target, require, document: { createElement: () => ({}) },
  });
  const blank = { id: 'a', kind: 'cloze', reviewReady: false, state: 'push' };
  function buttons(cards) {
    const controls = {};
    target.exports.highlightBrowserSelection({
      selectedCards: () => cards,
      selectedIds: new Set(cards.map(card => card.id)),
      nodes: new Map(cards.map(card => [card.id, card])),
      enabled: () => false, title: {}, zone: 'main',
      element: id => controls[id] ??= { replaceChildren() {}, append() {} },
    });
    return [controls['browser-enabled'].disabled, controls['browser-resume'].disabled];
  }
  assert.equal(buttons([blank])[0], false);
  assert.deepEqual(buttons([blank, { ...blank, id: 'b' }]), [false, false]);
  for (const blocker of [{ kind: 'folder' }, { deletedAt: '2026-01-01' }, { state: 'hold' }]) {
    assert.deepEqual(buttons([blank, { ...blank, id: 'b', ...blocker }]), [true, true]);
  }
});
