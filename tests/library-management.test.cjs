/** 合成资料库覆盖同卷移动、中断后恢复、路径冲突和跨盘失败。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const {
  createLibraryEntry,
  moveLibrary,
  recoverLibraryMove,
  readLibraryRegistry,
  setActiveLibrary,
  removeLibraryEntry,
  registerLibraryAtPath,
  inspectLibraryDestination,
  validateLibraryChoice,
  Repository,
} = require('../dist/storage-test.cjs');

function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'kn-library-move-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const state = join(home, 'state');
  const data = join(home, 'data');
  const parent = join(home, 'dest');
  fs.mkdirSync(parent);
  const { created } = createLibraryEntry(state, data, 'Notes', join(home, 'before'));
  const db = new Repository(join(created.path, 'library'));
  db.setSetting('backupSettings', { enabled: true });
  const node = db.create({
    kind: 'topic',
    parentId: db.ensureDefaultFolder(),
    title: '合成卡片',
    content: '移动前正文',
  }).node;
  db.close();
  const current = () => readLibraryRegistry(state).libraries.find(l => l.id === created.id);
  return { home, state, data, parent, created, current, node };
}

test('本地显示名独立于目录，移动、移除及重新登记保留身份和整库文件', t => {
  const { home, state, data, parent, created, current, node } = fixture(t);
  const input = { mode: 'create', name: 'ABC', displayName: ' 中文名称 ', path: home };
  assert.equal(validateLibraryChoice(input, state).displayName, '中文名称');
  assert.throws(() => validateLibraryChoice({ ...input, displayName: 'x'.repeat(81) }, state));
  assert.equal(fs.existsSync(join(home, 'ABC')), false);
  const original = created.path;
  fs.writeFileSync(join(original, 'attachment.bin'), '合成附件');
  const files = fs
    .readdirSync(original, { recursive: true })
    .filter(name => fs.statSync(join(original, name)).isFile());
  const contents = files.map(name => fs.readFileSync(join(original, name)));
  moveLibrary(state, data, created, parent);
  const entry = current();
  assert.equal(entry.path, join(parent, 'Notes'));
  assert.equal(fs.existsSync(original), false);
  assert.equal(entry.sharedId, created.sharedId);
  files.forEach((name, i) => assert.deepEqual(fs.readFileSync(join(entry.path, name)), contents[i]));
  assert.throws(() => moveLibrary(state, data, created, home));
  removeLibraryEntry(state, data, entry.id, 'detach', entry);
  const detached = readLibraryRegistry(state);
  assert.equal(inspectLibraryDestination(entry.path), 'existing');
  assert.throws(() => validateLibraryChoice({mode: 'createAt', name: '新建', path: entry.path}, state));
  assert.deepEqual(readLibraryRegistry(state), detached);
  files.forEach((name, i) => assert.deepEqual(fs.readFileSync(join(entry.path, name)), contents[i]));
  const choice = validateLibraryChoice({mode: 'open', path: entry.path}, state);
  const reopened = registerLibraryAtPath(state, data, choice.dataDir, undefined, true).entry;
  assert.equal(readLibraryRegistry(state).libraries.filter(item => item.sharedId === entry.sharedId).length, 1);
  assert.equal(reopened.sharedId, created.sharedId);
  const db = new Repository(join(reopened.path, 'library'));
  try {
    assert.equal(db.getSetting('backupSettings').enabled, true);
    assert.equal(db.getNode(node.id).title, '合成卡片');
  } finally {
    db.close();
  }
});

test('活动库、目录冲突、嵌套目录与跨盘错误都保留原登记', t => {
  const { state, data, parent, created, current } = fixture(t);
  const move = () => moveLibrary(state, data, created, parent);
  setActiveLibrary(state, created.id);
  assert.throws(move);
  setActiveLibrary(state, 'default');
  assert.throws(() => moveLibrary(state, data, created, created.path));
  fs.mkdirSync(join(parent, created.name));
  assert.throws(move);
  fs.rmdirSync(join(parent, created.name));
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === created.path) throw Object.assign(Error('cross device'), { code: 'EXDEV' });
    return rename(from, to);
  });
  assert.throws(move, /同盘/);
  assert.equal(current().path, created.path);
  assert.ok(fs.existsSync(created.path));
});

test('当前打开的库关闭后可连同数据和身份迁移到新路径', t => {
  const { state, data, parent, created, current, node } = fixture(t);
  setActiveLibrary(state, created.id);
  assert.throws(() => moveLibrary(state, data, created, parent));
  moveLibrary(state, data, created, parent, true);
  const moved = current();
  assert.equal(moved.path, join(parent, 'Notes'));
  assert.equal(moved.sharedId, created.sharedId);
  assert.equal(fs.existsSync(created.path), false);
  const db = new Repository(join(moved.path, 'library'));
  try {
    assert.equal(db.getSetting('backupSettings').enabled, true);
    assert.equal(db.getNode(node.id).title, '合成卡片');
  } finally {
    db.close();
  }
});

test('移动中断只在身份相符且唯一时恢复注册表', t => {
  const { state, data, parent, created, current } = fixture(t);
  const file = join(state, 'library-move.json');
  const target = join(parent, created.name);
  const record = { id: created.id, source: created.path, target, sharedId: created.sharedId };
  fs.writeFileSync(file, JSON.stringify(record));
  recoverLibraryMove(state, data);
  assert.equal(current().path, created.path);
  fs.writeFileSync(file, JSON.stringify(record));
  fs.mkdirSync(target);
  assert.throws(() => recoverLibraryMove(state, data));
  fs.rmdirSync(target);
  fs.renameSync(created.path, target);
  recoverLibraryMove(state, data);
  recoverLibraryMove(state, data);
  assert.equal(current().path, target);
  assert.equal(fs.existsSync(file), false);
});

test('跨卷复制路径校验后登记，保留原盘恢复副本', async t => {
  const { moveAcrossVolumes } = require('../dist/storage-test.cjs');
  const { state, data, parent, created, current } = fixture(t);
  const retained = await moveAcrossVolumes(state, data, created, parent);
  assert.equal(current().sharedId, created.sharedId);
  assert.equal(current().path, join(parent, created.name));
  assert.equal(fs.existsSync(created.path), false);
  const db = dir => fs.readFileSync(join(dir, 'library', 'library.sqlite'));
  assert.deepEqual(db(current().path), db(retained));
});

test('跨卷复制失败时原目录与登记不变', async t => {
  const { moveAcrossVolumes } = require('../dist/storage-test.cjs');
  const { state, data, parent, created, current } = fixture(t);
  t.mock.method(fs.promises, 'copyFile', async () => {
    throw Error('disk full');
  });
  await assert.rejects(moveAcrossVolumes(state, data, created, parent), /disk full/);
  assert.equal(current().path, created.path);
  assert.ok(fs.existsSync(created.path));
  assert.equal(fs.existsSync(join(parent, created.name)), false);
  assert.deepEqual(fs.readdirSync(parent), []);
});

test('建库目录拒绝写入时保留原登记', t => {
  const { state, data, parent } = fixture(t);
  const before = readLibraryRegistry(state);
  const mkdir = fs.mkdirSync;
  t.mock.method(fs, 'mkdirSync', (path, ...args) => {
    if (path === join(parent, 'Denied')) throw Object.assign(Error('permission denied'), { code: 'EACCES' });
    return mkdir(path, ...args);
  });
  assert.throws(() => createLibraryEntry(state, data, 'Denied', parent), /permission denied/);
  assert.deepEqual(readLibraryRegistry(state), before);
  assert.equal(fs.existsSync(join(parent, 'Denied')), false);
});
