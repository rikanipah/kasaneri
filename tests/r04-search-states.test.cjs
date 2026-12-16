const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService, CardCatalog } = require('../dist/storage-test.cjs');

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'r04-search-'));
  let now = Date.now() + 60000;
  const db = (await openLibraryV48(join(root, 'lib'), join(root, 'backup'), now)).repository;
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const study = await StudyService.create(db, () => now);
  const catalog = new CardCatalog(db, () => now);
  const folderId = db.create({ kind: 'folder', title: '空白卡片目录' }).node.id;
  const add = (kind, parentId = folderId) => {
    const node = db.create({ kind, parentId }).node;
    assert.match(node.title, /^空白卡片\(\d+\)$/);
    assert.equal(node.content, '');
    assert.equal(node.answer, '');
    study.register(node.id);
    return node.id;
  };
  function check(filter, expected) {
    const query = { folderId, sort: 'state', ...filter };
    const page = catalog.list(query);
    const tree = catalog.tree(query);
    const flat = tree.flatMap(branch => branch.items);
    const ids = rows => rows.map(row => row.id).sort();
    assert.deepEqual(ids(page.items), [...expected].sort(), JSON.stringify(filter));
    assert.equal(page.total, expected.length);
    assert.deepEqual(ids(flat), ids(page.items), '普通浏览树和列表都保留匹配的留存卡');
    for (const node of flat) assert.equal(node.state, page.items.find(row => row.id === node.id).state, node.title);
    for (const row of [...page.items, ...flat]) {
      const real = study.nodeState(row.id);
      for (const key of ['hold', 'pushEnabled', 'reviewEnabled']) assert.equal(!!row[key], real[key], key);
      assert.equal(row.title, db.getNode(row.id).title);
    }
    return { rows: page.items, tree };
  }
  const hold = (ids, on) => {
    now += 1000;
    study.setHoldBatch(ids, on);
  };
  return { db, study, check, add, hold, catalog };
}

test('V48 空白卡按标题和类型交叉筛选，浏览树跨过未命中父卡，批量留存后仍可按标签查找', async t => {
  const { db, study, check, add, hold } = await fixture(t);
  const topic = add('topic'),
    material = add('material', topic),
    cloze = add('cloze', material);
  const other = add('cloze', db.create({ kind: 'folder', title: '另一个目录' }).node.id);
  study.setEnabled(cloze, true);
  study.setEnabled(other, true);
  const selected = [topic, material, cloze];
  function active() {
    check({ query: '@T ' + db.getNode(material).title, status: 'push' }, [material]);
    check({ query: '@Z 空白卡片', statuses: ['empty', 'push'] }, [topic]);
    const { rows, tree } = check({ query: '@Z@J 空白卡片', statuses: ['push', 'new'] }, [topic, cloze]);
    assert.equal(rows.find(x => x.id === cloze).state, 'new');
    assert.equal(rows.find(x => x.id === topic).state, 'push');
    assert.deepEqual(
      tree.find(branch => branch.parentId === topic).items.map(x => x.id),
      [cloze],
    );
    check({ query: '@B 留存判断' }, []);
  }
  active();
  hold([material], true);
  const mixed = check({ query: '空白卡片' }, selected);
  assert.deepEqual(
    mixed.tree.find(branch => branch.parentId === topic).items.map(x => x.id),
    [material],
  );
  assert.deepEqual(
    mixed.tree.find(branch => branch.parentId === material).items.map(x => x.id),
    [cloze],
  );
  assert.equal(db.getNode(cloze).parentId, material);
  hold([topic, cloze], true);
  assert.ok(check({ query: '@B 留存判断 空白卡片' }, selected).rows.every(row => row.state === 'hold'));
  check({ query: '@T @B 留存判断', kinds: ['material', 'cloze'], statuses: ['hold', 'new'] }, [material]);
  check({ query: '空白卡片', statuses: ['push', 'new', 'due', 'empty'] }, []);
  hold(selected, false);
  active();
});

test('V48 空白检测卡已有复习表行不代表已入复习，状态语法与浏览筛选同步进出留存', async t => {
  const { db, study, add, hold, check } = await fixture(t);
  const todo = add('cloze'),
    paused = add('cloze'),
    fresh = add('cloze');
  study.setEnabled(paused, true);
  study.setEnabled(paused, false);
  study.setEnabled(fresh, true);
  const ids = [todo, paused, fresh];
  function verify(held) {
    check({ status: 'push' }, held ? [] : [todo, paused]);
    check({ query: 'is:push' }, held ? [] : [todo, paused]);
    if (!held) {
      assert.equal(study.nodeState(paused).pushEnabled, true);
      assert.equal(db.getSetting('todoOrigin:' + paused).paused, true);
      assert.equal(check({ query: db.getNode(todo).title }, [todo]).rows[0].state, 'push');
    }
    for (const status of ['new', 'due', 'suspended']) {
      const expected = held ? [] : [status === 'suspended' ? paused : fresh];
      check({ query: '@J 空白卡片 is:' + status }, expected);
      const { rows } = check({ query: '@J 空白卡片', status }, expected);
      if (!held) assert.equal(rows[0].state, status === 'suspended' ? 'suspended' : 'new');
    }
    check({ query: '@J 空白卡片 -is:new' }, held ? ids : [todo, paused]);
  }
  verify(false);
  hold(ids, true);
  verify(true);
  hold(ids, false);
  verify(false);
});

test('V48 已完成的空白主题、提取及转换后的检测卡留存期间不误归暂停，恢复后仍已完成', async t => {
  const { study, add, hold, check } = await fixture(t);
  const ids = ['topic', 'material', 'topic', 'material'].map(kind => add(kind));
  for (const id of ids) study.gradeTreeReading({ id, action: 'dismiss' });
  const converted = ids.slice(2);
  for (const id of converted) study.changeKind(id, 'cloze');
  function completed() {
    for (const id of ids) assert.equal(study.nodeState(id).dismissed, true);
    const { rows } = check({ status: 'completed', query: '空白卡片' }, ids);
    assert.ok(rows.every(row => row.state === 'completed'));
    check({ status: 'completed', query: '@J 空白卡片' }, converted);
    check({ statuses: ['push', 'suspended', 'hold', 'new', 'due'] }, []);
  }
  completed();
  hold(ids, true);
  check({ statuses: ['completed', 'suspended', 'push'] }, []);
  check({ query: '@B 留存判断', status: 'hold' }, ids);
  hold(ids, false);
  completed();
  study.setEnabled(converted[0], true);
  check({ status: 'completed', query: '@J 空白卡片' }, [converted[1]]);
  check({ status: 'new', query: '@J 空白卡片' }, [converted[0]]);
});
test('先修动态回锁时筛选、分页计数与出卡共用当前库的锁定集合', async t => {
  const { study, add, check, catalog } = await fixture(t);
  const a = add('cloze'),
    b = add('cloze'),
    c = add('cloze');
  for (const id of [a, b, c]) study.setEnabled(id, true);
  const edge = (id, prerequisiteId, mode) =>
    study.setPrerequisite({ id, prerequisiteId, mode, expected: mode ? null : 'require' });
  check({ status: 'blocked' }, []);
  edge(a, b, 'require');
  edge(b, c, 'require');
  check({ query: '@J is:blocked' }, [a, b]);
  check({ status: 'due' }, [c]);
  check({ query: '-is:blocked' }, [c]);
  check({ statuses: ['new', 'blocked'] }, [a, b, c]);
  const page = catalog.list({ status: 'blocked', sort: 'state', limit: 1 });
  assert.equal(page.total, 2);
  assert.equal(page.items[0].state, 'blocked');
  edge(a, b, null);
  check({ status: 'blocked' }, [b]);
  check({ query: 'is:new' }, [a, c]);
  edge(b, c, null);
  check({ status: 'blocked' }, []);
  check({ query: 'is:due' }, [a, b, c]);
});
test('缺少排程行时不推测学习阶段，注册后恢复正常待办', async t => {
  const { db, study, catalog } = await fixture(t);
  const parentId = db.create({ kind: 'folder', title: '隔离' }).node.id;
  const id = db.create({ kind: 'cloze', parentId }).node.id;
  const rows = status => catalog.list({ nodeIds: [id], status }).items.map(row => row.state);
  assert.deepEqual(rows('unscheduled'), ['unscheduled']);
  assert.deepEqual(rows('suspended'), []);
  assert.deepEqual(rows('new'), []);
  study.register(id);
  assert.deepEqual(rows('unscheduled'), []);
  assert.deepEqual(rows('push'), ['push']);
});
