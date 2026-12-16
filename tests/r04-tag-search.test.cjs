const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService, CardCatalog, CardRelations } = require('../dist/storage-test.cjs');

test('@B 保留标签仅匹配系统值，普通标签仍支持子串和字面通配符', async t => {
  const root = mkdtempSync(join(tmpdir(), 'r04-tags-'));
  const now = Date.now();
  const { repository: db } = await openLibraryV48(join(root, 'db'), join(root, 'backup'), now);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const study = await StudyService.create(db, () => now);
  const catalog = new CardCatalog(db, () => now);
  const relations = new CardRelations(db);
  const parentId = db.create({ kind: 'folder', title: '标签目录' }).node.id;
  await study.hierarchyChanged();
  function card(title, tag) {
    const id = db.create({ parentId, kind: 'cloze', title, content: '问题', answer: '答案' }).node.id;
    study.register(id);
    if (tag) db.query('INSERT INTO node_tags(node_id,tag) VALUES(?,?)').run(id, tag);
    return id;
  }
  const host = card('入口'),
    held = card('例题一'),
    buried = card('例题二'),
    leech = card('例题三', 'leech');
  study.setHold(held, true);
  study.bury(buried);
  const threshold = card('例题四', 'threshold'),
    unburied = card('例题五', 'unburied');
  const leeches = card('例题六', 'leeches'),
    symbols = card('例题七', '实验%_标签');
  const control = card('例题八', '实验甲标签'),
    special = card('例题九', 'constructor');
  const ids = rows => rows.map(row => row.id).sort();
  for (const query of ['@B 留存判断', '@B 留存判定', '@b HOLD', '@J @B On hold 例题']) {
    assert.deepEqual(ids(catalog.list({ query }).items), [held], query);
  }
  for (const [query, expected] of [
    ['@B 已搁置', [buried]],
    ['@B buried', [buried]],
    ['@B leech', [leech]],
    ['@j @b lee 例题', [leech, leeches]],
    ['@B resh', [threshold]],
    ['@B 实验', [symbols, control]],
    ['@B %_', [symbols]],
    ['@B constructor', [special]],
  ]) {
    const sorted = expected.sort();
    assert.deepEqual(ids(catalog.list({ query }).items), sorted, query);
    assert.deepEqual(ids(db.search(query)), sorted, query);
    assert.deepEqual(ids(relations.search(host, query)), sorted, query);
  }
  assert.deepEqual(
    ids(catalog.list({ query: '@B' }).items),
    [held, buried, leech, threshold, unburied, leeches, symbols, control, special].sort(),
  );
  study.setHold(held, false);
  assert.deepEqual(ids(catalog.list({ query: '@B 留存判断' }).items), []);
  assert.deepEqual(ids(catalog.list({ query: '@B threshold' }).items), [threshold]);
});
