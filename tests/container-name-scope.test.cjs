const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository } = require('../dist/storage-test.cjs');

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kn-container-name-'));
  const db = new Repository(dir);
  t.after(() => {
    try { db.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return db;
}

function check(node, id, parentId, title) {
  assert.ok(node, `找不到容器 ${id}`);
  assert.equal(node.id, id);
  assert.equal(node.parentId, parentId);
  assert.equal(node.title, title);
}

for (const action of ['跨父移动', '回收站恢复']) {
  test(`待办文件夹${action}：同名顺延，原子树随原 ID 保留`, t => {
    const db = repo(t);
    const add = (title, parentId = null) => db.create({ kind: 'folder', title, parentId }).node.id;
    const source = add('来源');
    const target = add('目标');
    const id = add('数学', action === '跨父移动' ? source : target);
    const child = add('子目录', id);
    if (action === '回收站恢复') db.remove(id);
    const first = add('数学', target);
    const second = add('数学(2)', target);
    add('数学(3)', source);
    if (action === '跨父移动') db.move(id, target);
    else db.trashRestore(id);

    check(db.getNode(first), first, target, '数学');
    check(db.getNode(second), second, target, '数学(2)');
    check(db.getNode(child), child, id, '子目录');
    check(db.getNode(id), id, target, '数学(3)');
  });
}

for (const zone of ['review', 'system']) {
  for (const action of ['新建', '改名', '移动', '恢复']) {
    test(`${zone} 容器${action}：仅同父级续号，保留先占者和操作对象身份`, t => {
      const zones = repo(t).zones;
      const add = (title, parentId = null) => zones.createContainer(zone, title, parentId);
      const source = add('来源');
      const target = add('目标');
      const name = '数学(2)';
      const other = add('数学(3)', source);
      let id, snapshot;
      if (action === '恢复') {
        id = add(name, target);
        snapshot = zones.removeContainer(zone, id);
      }
      const first = add(name, target);
      if (action === '新建') id = add(name, target);
      if (action === '改名') {
        id = add('原名', target);
        zones.renameContainer(zone, id, name);
      }
      if (action === '移动') {
        id = add(name, source);
        zones.moveContainer(zone, id, target);
      }
      if (action === '恢复') zones.restoreContainer(zone, snapshot);

      assert.notEqual(id, first);
      const rows = zones.listContainers(zone);
      const get = key => rows.find(row => row.id === key);
      check(get(other), other, source, '数学(3)');
      check(get(first), first, target, name);
      check(get(id), id, target, '数学(3)');
      zones.renameContainer(zone, id, '数学(3)');
      check(zones.listContainers(zone).find(row => row.id === id), id, target, '数学(3)');
    });
  }
}

for (const zone of ['todo', 'review', 'system']) {
  test(`${zone} 单级删除上提子容器避让同名，撤销还原原名且不覆盖后续改名`, t => {
    const db = repo(t);
    const todo = zone === 'todo';
    const add = (title, parentId = null) => todo ? db.create({ kind: 'folder', title, parentId }).node.id
      : db.zones.createContainer(zone, title, parentId);
    const get = id => todo ? db.getNode(id) : db.zones.listContainers(zone).find(row => row.id === id);
    const root = add('上级');
    const parent = add('待删', root);
    const keep = add('保留', root);
    add('修改', root);
    const one = add('保留', parent);
    const two = add('修改', parent);
    const snapshot = todo ? db.remove(parent, 'single') : db.zones.removeContainer(zone, parent, false, true);
    check(get(keep), keep, root, '保留');
    check(get(one), one, root, '保留(2)');
    check(get(two), two, root, '修改(2)');
    if (todo) db.rename(two, '手动改名');
    else db.zones.renameContainer(zone, two, '手动改名');
    if (todo) db.trashRestore(parent);
    else db.zones.restoreContainer(zone, snapshot);
    check(get(one), one, parent, '保留');
    check(get(two), two, parent, '手动改名');
  });
}

for (const zone of ['review', 'system']) {
  test(`${zone} 位置校验失败回滚自动改名，撤销时原名被占则重新取号`, t => {
    const { zones } = repo(t);
    const add = (title, parent = null) => zones.createContainer(zone, title, parent);
    const get = id => zones.listContainers(zone).find(row => row.id === id);
    const source = add('来源'), target = add('目标');
    const id = add('同名', source);
    add('同名', target);
    assert.throws(() => zones.moveContainer(zone, id, target, 'missing-peer'));
    check(get(id), id, source, '同名');
    const undo = zones.moveContainer(zone, id, target);
    check(get(id), id, target, '同名(2)');
    add('同名', source);
    add('同名(2)', source);
    zones.moveContainer(zone, id, source, undefined, false, undo);
    check(get(id), id, source, '同名(3)');
  });
}

for (const zone of ['todo', 'review', 'system']) {
  test(`${zone} 父子同名单级删除与还原按事务最终位置判重`, t => {
    const db = repo(t);
    const todo = zone === 'todo';
    const add = (title, parentId = null) => todo ? db.create({ kind: 'folder', title, parentId }).node.id
      : db.zones.createContainer(zone, title, parentId);
    const get = id => todo ? db.getNode(id) : db.zones.listContainers(zone).find(row => row.id === id);
    const parent = add('同名');
    const child = add('同名', parent);
    const snapshot = todo ? db.remove(parent, 'single') : db.zones.removeContainer(zone, parent, false, true);
    check(get(child), child, null, '同名');
    if (todo) db.trashRestore(parent);
    else db.zones.restoreContainer(zone, snapshot);
    check(get(parent), parent, null, '同名');
    check(get(child), child, parent, '同名');
  });
}
