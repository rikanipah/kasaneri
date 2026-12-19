const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, existsSync, writeFileSync, readFileSync, mkdirSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  onboardingDefaults, validateLibraryChoice, prepareLibraryStartup, openLibraryV48, readLibraryRegistry,
  createLibraryEntry, setActiveLibrary,
} = require('../dist/storage-test.cjs');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'l01-'));
  const state = join(root, 'state'), data = join(root, 'data'), parent = join(root, '库目录');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const choose = input => validateLibraryChoice(input, state);
  const boot = (saved, ask) => prepareLibraryStartup(state, data, saved, ask);
  const seed = async dir => {
    const { repository } = await openLibraryV48(dir, join(root, 'backups'), Date.now());
    try { return repository.create({ kind: 'folder', title: '对照' }).node.id; }
    finally { repository.close(); }
  };
  return { root, state, data, parent, choose, boot, seed };
}

const unexpected = async () => assert.fail('已有库不应再次引导');

test('L01 初次启动取消和无效提交均不生成默认空库、启动配置及登记', async t => {
  const { root, state, parent, data, choose, boot } = fixture(t);
  const before = readdirSync(root);
  assert.deepEqual(onboardingDefaults(data), { name: 'data', path: root });
  assert.equal(await boot(null, async () => null), null);
  for (const value of [
    { mode: 'open', path: parent },
    { mode: 'create', name: 'NUL', path: parent },
    { mode: 'create', name: '../outside', path: parent },
    { mode: 'create', name: 'Inside', path: state },
    { mode: 'create', name: 'Inside', path: 'relative' },
    { mode: 'unknown', path: parent },
  ]) assert.throws(() => choose(value));
  assert.deepEqual(readdirSync(root), before);
});

test('L01 指定名称和父目录后仅建立一库，次库切换后按登记重开', async t => {
  const { state, data, parent, choose, boot, seed } = fixture(t);
  mkdirSync(parent);
  writeFileSync(join(parent, 'keep.txt'), '不移动');
  const first = choose({ mode: 'create', name: 'Study-01', path: parent, backup: true, sync: false });
  assert.equal(existsSync(first.dataDir), false);
  const result = await boot(null, async () => first);
  assert.equal(result.entry.name, 'Study-01');
  assert.deepEqual(result.chosen.initialOptions, { backup: true, sync: false });
  assert.equal(result.paths.libraryDir, join(parent, 'Study-01', 'library'));
  assert.equal(readLibraryRegistry(state).libraries.length, 1);
  assert.equal(existsSync(data), false);
  assert.equal(readFileSync(join(parent, 'keep.txt'), 'utf8'), '不移动');
  await seed(result.paths.libraryDir);
  const saved = { dataDir: first.dataDir };
  const reopened = await boot(saved, unexpected);
  assert.equal(reopened.entry.sharedId, result.entry.sharedId);
  assert.throws(() => choose({ mode: 'create', name: 'Study-01', path: parent }));
  const second = createLibraryEntry(state, first.dataDir, 'Second', parent).created;
  await seed(join(second.path, 'library'));
  setActiveLibrary(state, second.id);
  const switched = await boot(saved, unexpected);
  assert.equal(switched.entry.id, second.id);
  assert.equal(readLibraryRegistry(state).libraries.length, 2);
  assert.equal(existsSync(data), false);
});

for (const flat of [true, false]) {
  test('L01 已有' + (flat ? '平铺' : '嵌套') + '资料库保留内容，确认打开不设置新库选项', async t => {
    const { root, parent, data, choose, boot, seed } = fixture(t);
    const id = await seed(flat ? parent : join(parent, 'library'));
    const old = choose({ mode: 'open', path: parent, backup: false, sync: false });
    assert.deepEqual(old, { dataDir: parent });
    const result = await boot(null, async () => old);
    assert.equal(existsSync(data), false);
    const reopened = await boot(old, unexpected);
    assert.equal(reopened.paths.libraryDir, result.paths.libraryDir);
    const { repository } = await openLibraryV48(reopened.paths.libraryDir, join(root, 'backup'), Date.now());
    try { assert.equal(repository.getNode(id).title, '对照'); }
    finally { repository.close(); }
  });
}

test('L01 旧默认库直接启动，活动库失踪不创建替代库', async t => {
  const { data, state, parent, boot, seed } = fixture(t);
  await seed(join(data, 'library'));
  const ready = await boot(null, unexpected);
  assert.equal(ready.paths.libraryDir, join(data, 'library'));
  const second = createLibraryEntry(state, data, 'Missing', parent).created;
  setActiveLibrary(state, second.id);
  const before = readFileSync(join(state, 'libraries.json'));
  await assert.rejects(boot(null, unexpected), /库目录不存在/);
  assert.deepEqual(readFileSync(join(state, 'libraries.json')), before);
  assert.equal(existsSync(join(second.path, 'library', 'library.sqlite')), false);
});

for (const schemaVersion of [1, 2]) {
  test('L01 v' + schemaVersion + ' 旧默认登记失踪不替换身份，找回后仍按旧名称启动', async t => {
    const { state, data, boot, seed } = fixture(t);
    mkdirSync(state);
    mkdirSync(join(data, 'library'), { recursive: true });
    const sharedId = '7f2e94da-3999-436d-a83c-8216dea41e20';
    const entry = { id: 'default', name: 'Old', ...(schemaVersion === 2 ? { sharedId } : {}) };
    const original = JSON.stringify({ schemaVersion, activeId: 'default', libraries: [entry] });
    const file = join(state, 'libraries.json');
    writeFileSync(file, original);
    await assert.rejects(boot(null, unexpected), /库目录不存在/);
    assert.equal(readFileSync(file, 'utf8'), original);
    assert.deepEqual(readdirSync(state), ['libraries.json']);
    await seed(join(data, 'library'));
    const ready = await boot(null, unexpected);
    assert.equal(ready.entry.name, 'Old');
    if (schemaVersion === 2) assert.equal(ready.entry.sharedId, sharedId);
    else assert.equal(readFileSync(file + '.v1.bak', 'utf8'), original);
    const next = createLibraryEntry(state, data, 'Second').created;
    assert.equal(next.path, join(data, 'libraries', 'Second'));
  });
}

test('L01 遗留初设必须匹配同一已确认库，不得在失踪目录补建', async t => {
  const { state, data, parent, choose, boot, seed } = fixture(t);
  const initialOptions = { backup: false, sync: true };
  await assert.rejects(boot({ dataDir: data, initialOptions }, unexpected));
  assert.equal(existsSync(state), false);
  assert.equal(existsSync(data), false);
  const first = await boot(null, async () => choose({ mode: 'create', path: parent, name: 'First', sync: true }));
  const saved = first.chosen;
  const file = join(state, 'libraries.json');
  const original = readFileSync(file);
  assert.equal((await boot(saved, unexpected)).entry.sharedId, first.entry.sharedId);
  await assert.rejects(boot({ ...saved, initialSharedId: 'wrong' }, unexpected));
  await assert.rejects(boot({ ...saved, dataDir: data }, unexpected));
  await assert.rejects(boot({ ...saved, initialOptions: { backup: 1, sync: true } }, unexpected));
  await seed(first.paths.libraryDir);
  assert.equal((await boot({ dataDir: saved.dataDir, initialOptions }, unexpected)).entry.sharedId, first.entry.sharedId);
  writeFileSync(join(first.paths.libraryDir, 'library.sqlite'), 'corrupt');
  await assert.rejects(boot(saved, unexpected));
  assert.deepEqual(readFileSync(file), original);
});

test('L01 阻止新库嵌入未登记的命名库、数据库子目录或目录联接', async t => {
  const { root, parent, state, data, boot, choose, seed } = fixture(t);
  const first = await boot(null, async () => choose({ mode: 'create', path: parent, name: 'Main' }));
  await seed(first.paths.libraryDir);
  const alias = join(root, 'alias');
  require('node:fs').symlinkSync(first.dataDir, alias, 'junction');
  for (const path of [first.dataDir, first.paths.libraryDir, join(alias, 'assets', 'deeper')]) {
    assert.throws(() => validateLibraryChoice({ mode: 'create', path, name: 'Other' }, join(root, 'other-state')));
    assert.throws(() => createLibraryEntry(join(root, 'other-state'), data, 'Other', path));
    assert.equal(existsSync(join(path, 'Other')), false);
  }
  assert.equal(readLibraryRegistry(state).libraries.length, 1);
});

test('L01 占用默认路径时建议未用库名，确认后目标被抢占也不接管空目录', async t => {
  const { root, data, state, choose, boot } = fixture(t);
  mkdirSync(join(data, 'library'), { recursive: true });
  mkdirSync(join(root, 'data-2'));
  const suggestion = onboardingDefaults(data);
  const choice = choose({ mode: 'create', ...suggestion });
  assert.equal(existsSync(choice.dataDir), false);
  mkdirSync(choice.dataDir);
  await assert.rejects(boot(null, async () => choice));
  assert.deepEqual(readdirSync(choice.dataDir), []);
  assert.equal(existsSync(state), false);
  const old = choose({ path: choice.dataDir });
  assert.equal((await boot(null, async () => old)).dataDir, choice.dataDir);
});

const { linuxDataDirectory, usesLibraryChooser, checkedLibraryPaths, setLibrarySyncEnabled } = require('../dist/storage-test.cjs');
const { renameSync } = require('node:fs');

test('Linux 无库引导、取消、初设与显式路径分离', async t => {
  const { root, state, parent, seed, choose } = fixture(t);
  for (const platform of ['linux', 'win32']) {
    assert.equal(usesLibraryChooser(platform, undefined), true);
    assert.equal(usesLibraryChooser(platform, parent), false);
  }
  const boot = (saved, ask) => prepareLibraryStartup(state, linuxDataDirectory(root), saved, ask);
  assert.equal(await boot(null, async () => null), null);
  assert.equal(existsSync(join(root, 'kasaneri')), false);
  assert.equal(existsSync(state), false);
  const first = await boot(null, async () => choose({ mode: 'create', name: 'Alpha', path: parent }));
  assert.equal(first.dataDir, join(parent, 'Alpha'));
  assert.equal((await boot(first.chosen, unexpected)).entry.sharedId, first.entry.sharedId);
  await seed(first.paths.libraryDir);
  assert.equal((await boot({ dataDir: first.dataDir }, unexpected)).entry.sharedId, first.entry.sharedId);
});

for (const flat of [true, false]) for (const fallback of ['leafloop', 'incremental-reading']) {
  test('Linux 已登记库失踪不接管旧目录、同名替代库或后台同步 '+fallback+' flat='+flat, async t => {
    const { root, state, seed } = fixture(t);
    const original = join(root, 'kasaneri'), parked = join(root,'parked'), other = join(root, fallback);
    const boot = () => prepareLibraryStartup(state, linuxDataDirectory(root), null, unexpected);
    await seed(flat ? original : join(original, 'library'));
    const first = await boot();
    setLibrarySyncEnabled(state,first.entry.id,false);
    const before = readFileSync(join(state,'libraries.json'));
    renameSync(original,parked);
    await seed(join(other,'library'));
    const file = join(other,'library','library.sqlite'), contents = readFileSync(file);
    await assert.rejects(boot(),/库目录不存在/);
    assert.deepEqual(readFileSync(file),contents);
    assert.equal(existsSync(join(other,'library','.kasaneri-identity.json')),false);
    assert.equal(existsSync(original),false);
    assert.throws(()=>checkedLibraryPaths(other,readLibraryRegistry(state),first.entry.id), /身份不一致/);
    renameSync(other,original);
    await assert.rejects(boot(),/身份不一致/);
    assert.throws(()=>checkedLibraryPaths(original,readLibraryRegistry(state),first.entry.id), /身份不一致/);
    assert.deepEqual(readFileSync(join(state,'libraries.json')),before);
    renameSync(original,other);
    renameSync(parked,original);
    const recovered = await boot();
    assert.equal(recovered.entry.sharedId, first.entry.sharedId);
    assert.equal(recovered.entry.syncEnabled,false);
    assert.deepEqual(readFileSync(file),contents);
  });
}
for (const name of ['leafloop', 'incremental-reading']) {
  test('Linux 无登记时识别旧库，之后优先恢复原路径 '+name, async t => {
    const { root, state, seed } = fixture(t);
    const dir=join(root,name);
    const boot=()=>prepareLibraryStartup(state,linuxDataDirectory(root),null,unexpected);
    await seed(dir);
    const first=await boot();
    assert.equal(first.dataDir,dir);
    await seed(join(root,'kasaneri','library'));
    const second=await boot();
    assert.equal(second.dataDir,dir);
    assert.equal(second.entry.sharedId,first.entry.sharedId);
    assert.equal(second.paths.libraryDir,join(dir,'library'));
  });
}