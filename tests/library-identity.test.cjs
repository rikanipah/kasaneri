/** 临时目录覆盖库身份迁移、目录别名和旧注册表冲突。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtempSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, symlinkSync, cpSync, linkSync } = require('node:fs');
const {
  createLibraryEntry, readLibraryRegistry, registerLibraryAtPath, removeLibraryEntry,
  renameLibraryEntry, resolveLibraryPaths, setActiveLibrary, setLibrarySyncEnabled, checkedLibraryPaths, previewLibraryMigration, initializeNamedDefault,
} = require('../dist/storage-test.cjs');

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-identity-'));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const data = join(root,'data'), state = join(root,'state');
  mkdirSync(state);
  return {root, data, state, file:join(state,'libraries.json')};
}

test('旧注册表首次迁移备份原文，重启、暂停与切换保留共享身份', t => {
  const {state, file} = setup(t);
  const old = JSON.stringify({activeId:'lib-a',libraries:[
    {id:'default',name:'Home',createdAt:'a'},
    {id:'lib-a',name:'Second',createdAt:'b',syncEnabled:false},
  ]});
  writeFileSync(file,old);
  const first = readLibraryRegistry(state);
  assert.equal(first.schemaVersion,2);
  const shared = first.libraries[1].sharedId;
  assert.match(shared,/^[a-f0-9-]{36}$/);
  assert.notEqual(shared,first.libraries[0].sharedId);
  assert.equal(first.activeId,'lib-a');
  assert.equal(first.libraries[1].syncEnabled,false);
  assert.deepEqual(readLibraryRegistry(state),first);
  assert.throws(() => renameLibraryEntry(state,'lib-a','New'));
  setLibrarySyncEnabled(state,'lib-a',true);
  setActiveLibrary(state,'default');
  assert.equal(readLibraryRegistry(state).libraries[1].sharedId,shared);
  assert.equal(readFileSync(file+'.v1.bak','utf8'),old);
});

test('新建拒绝同目录、嵌套路径和别名，打开别名复用已登记库', t => {
  const {root,data,state} = setup(t);
  const entry = createLibraryEntry(state,data,'One').created;
  const dir = resolveLibraryPaths(data,entry).libraryDir;
  const alias = join(root,'alias');
  symlinkSync(dir,alias,'junction');
  writeFileSync(join(dir,'library.sqlite'),'fixture');
  for (const path of [dir,alias,join(alias,'child'),join(data,'library'),join(data,'libraries','One')])
    assert.throws(() => createLibraryEntry(state,data,'Other',path));
  assert.throws(() => createLibraryEntry(state,data,'Relative','relative'));
  assert.equal(registerLibraryAtPath(state,data,alias,undefined,true).entry.id,entry.id);
  const hard = join(root,'hard');
  mkdirSync(hard);
  linkSync(join(dir,'library.sqlite'),join(hard,'library.sqlite'));
  assert.throws(() => registerLibraryAtPath(state,data,hard,undefined,true));
  assert.equal(readLibraryRegistry(state).libraries.length,2);
});

test('旧库目录冲突不能删除托管库或向其导出', t => {
  const {data,state,file} = setup(t);
  const dir = join(data,'libraries','lib-a');
  mkdirSync(dir,{recursive:true});
  writeFileSync(join(dir,'library.sqlite'),'sentinel');
  writeFileSync(file, JSON.stringify({activeId:'lib-b',libraries:[
    {id:'lib-a',name:'Managed'}, {id:'lib-b',name:'Alias',path:dir},
  ]}));
  const registry = readLibraryRegistry(state);
  assert.throws(() => removeLibraryEntry(state,data,'lib-a'));
  assert.equal(readFileSync(join(dir,'library.sqlite'),'utf8'),'sentinel');
  assert.throws(() => checkedLibraryPaths(data,registry,'lib-a'));
});

test('移动资料库后重新打开保留原 ID 和暂停设置，仍存在的副本不能接管身份', t => {
  const {root,data,state} = setup(t);
  const src = join(root,'One'), dest = join(root,'moved'), clone = join(root,'clone');
  const entry = createLibraryEntry(state,data,'One',root).created;
  writeFileSync(join(src,'library','library.sqlite'),'fixture');
  setLibrarySyncEnabled(state,entry.id,false);
  cpSync(src,clone,{recursive:true});
  assert.throws(() => registerLibraryAtPath(state,data,clone,undefined,true));
  renameSync(src,dest);
  const moved = registerLibraryAtPath(state,data,dest,undefined,true).entry;
  assert.equal(moved.id,entry.id);
  assert.equal(moved.sharedId,entry.sharedId);
  assert.equal(moved.path,dest);
  assert.equal(moved.syncEnabled,false);
  assert.equal(readLibraryRegistry(state).libraries.length,2);
});

test('无法解析、新版本、重复共享 ID 均不得覆盖注册表', t => {
  const {state,file} = setup(t);
  const sharedId = 'aa7c5693-b581-4d85-9c5f-bb3df1718527';
  for (const raw of ['{', '{"schemaVersion":99}', JSON.stringify({schemaVersion:2,activeId:'default',
    libraries:[{id:'default',sharedId},{id:'lib-b',sharedId}]})]) {
    writeFileSync(file,raw);
    assert.throws(() => renameLibraryEntry(state,'default','New'));
    assert.equal(readFileSync(file,'utf8'),raw);
  }
});

test('库名对应整库文件夹，支持多语言，拒绝系统名、路径片段与覆盖，改名保留两个 ID', t => {
  const {root,data,state} = setup(t);
  for (const name of ['中文?', 'CON.txt', 'LPT².log', 'NUL .txt', ' 资料', 'a\\b', 'a*', 'a"', 'a<', 'a>', 'a|', 'a\nb', 'NUL','com1','LPT9','a/b','A:B','../Bad','A.','A ','','x'.repeat(65)])
    assert.throws(() => createLibraryEntry(state,data,name,root));
  const first = createLibraryEntry(state,data,'Study-01',root).created;
  assert.equal(first.path,join(root,'Study-01'));
  assert.throws(() => createLibraryEntry(state,data,'study-01',root));
  const paths = resolveLibraryPaths(data, first);
  assert.equal(paths.libraryDir,join(first.path,'library'));
  assert.equal(paths.trashDir,join(first.path,'trash'));
  writeFileSync(join(paths.libraryDir,'library.sqlite'),'sentinel');
  mkdirSync(join(root,'Existing'));
  assert.throws(() => renameLibraryEntry(state,first.id,'Existing',data));
  const renamed = renameLibraryEntry(state,first.id,'日本語 ノート',data).entry;
  assert.equal(renamed.sharedId,first.sharedId);
  assert.equal(renamed.id,first.id);
  assert.equal(readFileSync(join(root,'日本語 ノート','library','library.sqlite'),'utf8'),'sentinel');
  assert.equal(registerLibraryAtPath(state,data,renamed.path,undefined,true).entry.id,first.id);
});

test('首次引导以所选中文目录为整库，其他托管库不嵌入其中', t => {
  const {root,state}=setup(t);
  const data=join(root,'学习笔记');
  // Windows 禁止冒号，POSIX 允许冒号；两端都必须在登记前拒绝非法目录名。
  assert.throws(() => initializeNamedDefault(state, join(root, '中文\0')));
  if (process.platform === 'win32') assert.throws(() => initializeNamedDefault(state, join(root, '中文:')));
  else {
    const sample = setup(t);
    assert.equal(initializeNamedDefault(sample.state, join(sample.root, '中文:')).entry.name, '中文:');
  }
  const initial=initializeNamedDefault(state,data).entry;
  assert.equal(initial.name,'学习笔记');
  assert.equal(initial.path,data);
  assert.equal(initializeNamedDefault(state,data).entry.sharedId,initial.sharedId);
  const other=createLibraryEntry(state,data,'Work').created;
  assert.equal(other.path,join(root,'libraries','Work'));
  assert.throws(()=>createLibraryEntry(state,data,'Nested',data));
});

test('旧库 total 迁移预览不移动、改名或新建目标', t => {
  const {data,state,file}=setup(t);
  mkdirSync(join(data,'library'),{recursive:true});
  writeFileSync(join(data,'library','library.sqlite'),'unchanged');
  writeFileSync(file,JSON.stringify({activeId:'default',libraries:[{id:'default',name:'旧库'}]}));
  const old = readLibraryRegistry(state);
  const plan = previewLibraryMigration(state,data,'default','total');
  assert.equal(plan.target,join(data,'libraries','total'));
  assert.equal(plan.sharedId,old.libraries[0].sharedId);
  assert.equal(readFileSync(join(plan.source.libraryDir,'library.sqlite'),'utf8'),'unchanged');
  assert.equal(require('node:fs').existsSync(plan.target),false);
  assert.deepEqual(readLibraryRegistry(state),old);
});

test('移除后按共享身份恢复关闭选择，移位、重启和再次登记均不串用同名新库', t => {
  const {root,data,state,file} = setup(t);
  const first = createLibraryEntry(state,data,'Mirror',root).created;
  const sqlite = join(first.path,'library','library.sqlite');
  writeFileSync(sqlite,'fixture');
  const marker = join(first.path,'.kasaneri-identity.json');
  const original = readFileSync(marker,'utf8');
  setLibrarySyncEnabled(state,first.id,false);
  removeLibraryEntry(state,data,first.id);
  assert.equal(readFileSync(marker,'utf8'),original);
  const moved = join(root,'Moved');
  renameSync(first.path,moved);
  const other = createLibraryEntry(state,data,'Mirror',root).created;
  assert.notEqual(other.sharedId,first.sharedId);
  assert.notEqual(other.syncEnabled,false);
  setActiveLibrary(state,other.id);
  const restored = registerLibraryAtPath(state,data,join(moved,'library'),undefined,true).entry;
  assert.notEqual(restored.id,first.id);
  assert.equal(restored.sharedId,first.sharedId);
  assert.equal(restored.syncEnabled,false);
  assert.equal(readLibraryRegistry(state).libraries.find(x=>x.id===restored.id).syncEnabled,false);
  assert.equal(JSON.parse(readFileSync(file,'utf8')).detachedSyncOff,undefined);
  setLibrarySyncEnabled(state,restored.id,true);
  removeLibraryEntry(state,data,restored.id);
  assert.notEqual(registerLibraryAtPath(state,data,moved,undefined,true).entry.syncEnabled,false);
});

test('多个关闭的共享身份分别生效，损坏的关闭清单不被覆盖', t => {
  const {root,data,state,file} = setup(t);
  const entries = ['One','Two'].map(name => createLibraryEntry(state,data,name,root).created);
  for (const entry of entries) {
    writeFileSync(join(entry.path,'library','library.sqlite'),'fixture');
    setLibrarySyncEnabled(state,entry.id,false);
    removeLibraryEntry(state,data,entry.id);
  }
  const saved = readFileSync(file,'utf8');
  for (const bad of [null, 'bad', ['bad'], [JSON.parse(saved).libraries[0].sharedId]]) {
    const text = JSON.stringify({...JSON.parse(saved),detachedSyncOff:bad});
    writeFileSync(file,text);
    assert.throws(()=>registerLibraryAtPath(state,data,entries[0].path,undefined,true));
    assert.equal(readFileSync(file,'utf8'),text);
  }
  writeFileSync(file,saved);
  assert.equal(registerLibraryAtPath(state,data,entries[0].path,undefined,true).entry.syncEnabled,false);
  const second = createLibraryEntry(state,data,'Reinvited',root,entries[1].sharedId);
  assert.equal(second.created.syncEnabled,true);
  assert.equal(second.registry.libraries.find(item=>item.id===second.created.id).syncEnabled,true);
});

test('命名库仅允许本库首次建库，主文件丢失后不能恢复建库资格', async t => {
  const { root, data, state } = setup(t);
  const { prepareLibraryV48 } = require('../dist/storage-test.cjs');
  const fs = require('node:fs');
  const create = name => createLibraryEntry(state, data, name, root).created;
  const first = create('First'), second = create('Second');
  const check = entry => checkedLibraryPaths(data, readLibraryRegistry(state), entry.id);
  const dir = check(first).libraryDir;
  const other = check(second).libraryDir;
  const saved = join(root, 'saved');
  renameSync(dir, saved);
  mkdirSync(dir);
  assert.throws(() => check(first), /library\.sqlite/);
  cpSync(other, dir, { recursive: true });
  assert.throws(() => check(first), /library\.sqlite/);
  renameSync(dir, join(root, 'foreign'));
  renameSync(saved, dir);
  const { trashDir } = check(first);
  await prepareLibraryV48(dir, join(root, 'upgrade'), trashDir);
  assert.equal(check(first).libraryDir, dir);
  for (const name of ['library.sqlite', 'history.sqlite', 'fts.sqlite']) {
    renameSync(join(dir, name), join(root, name));
  }
  const before = fs.readdirSync(dir);
  assert.throws(() => check(first), /library\.sqlite/);
  assert.deepEqual(fs.readdirSync(dir), before);
  assert.equal(check(second).libraryDir, other);
});

test('首次建库标记损坏或移除失败时不创建数据库，排除故障后可重试', async t => {
  const { root, data, state } = setup(t);
  const fs = require('node:fs');
  const { prepareLibraryV48 } = require('../dist/storage-test.cjs');
  const { created } = createLibraryEntry(state, data, 'Retry', root);
  const check = () => checkedLibraryPaths(data, readLibraryRegistry(state), created.id);
  const { libraryDir, trashDir } = check();
  const pending = join(libraryDir, '.kasaneri-pending');
  const original = readFileSync(pending);
  const open = () => prepareLibraryV48(libraryDir, join(root, 'upgrade'), trashDir);
  writeFileSync(pending, '保留原件');
  assert.throws(check, /身份不一致/);
  await assert.rejects(open(), /身份不一致/);
  assert.equal(readFileSync(pending, 'utf8'), '保留原件');
  writeFileSync(pending, original);
  const unlink = fs.unlinkSync;
  const locked = t.mock.method(fs, 'unlinkSync', file => {
    if (file === pending) throw Error('pending locked');
    return unlink(file);
  });
  await assert.rejects(open(), /pending locked/);
  assert.deepEqual(readFileSync(pending), original);
  assert.equal(fs.existsSync(join(libraryDir, 'library.sqlite')), false);
  locked.mock.restore();
  await open();
  assert.equal(fs.existsSync(pending), false);
  assert.equal(check().libraryDir, libraryDir);
});
