/** 整库灾备只使用临时资料库和独立目标目录。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, basename } = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  openLibraryV48,
  Repository,
  registerBackupIpc,
  writeBackupPackage,
  saveBeforeRestore,
  validateSnapshot,
  extractLibraryPackage,
  importLibraryAsNew,
  resolveLibraryPaths,
  StudyService,
  readLibraryRegistry,
} = require('../dist/storage-test.cjs');

const hour = 3600000;
const sha = data => createHash('sha256').update(data).digest('hex');
async function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-full-backup-'));
  const library = join(root, 'source', 'library');
  const out = join(root, 'out');
  const state = join(root, 'state');
  const data = join(root, 'data');
  fs.mkdirSync(out);
  const { repository: db } = await openLibraryV48(library, join(root, 'upgrade'));
  const peers = [];
  t.after(() => {
    for (const peer of peers) if (peer.db.isOpen) peer.close();
    if (db.db.isOpen) db.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const card = db.create({
    kind: 'cloze',
    parentId: db.ensureDefaultFolder(),
    title: '检测',
    content: '第一版',
    answer: '答案',
  }).node;
  function edit(content) {
    db.save({ id: card.id, revision: db.getNode(card.id).revision, content, answer: '答案' });
  }
  const make = (check = () => {}) => writeBackupPackage(library, '合成资料库', out, check);
  const load = path => importLibraryAsNew(state, data, path);
  return { root, library, out, state, data, db, card, edit, make, load, peers };
}

test('单文件灾备保留评分、旧附件、回溯前版本及单文件快照剩余寿命，独立导入不携带本机身份', async t => {
  const { root, library, data, out, db, card, edit, make, load } = await fixture(t);
  const bytes = Buffer.from('历史内容');
  const id = sha(bytes);
  fs.mkdirSync(join(library, 'assets'), { recursive: true });
  fs.writeFileSync(join(library, 'assets', id), bytes);
  db.registerAsset({ id, relativePath: id, mime: 'application/octet-stream', size: bytes.length, filename: 'old.bin' });
  edit('![[asset:' + id + ']]');
  db.setSetting('backupSettings', { enabled: true, folder: out });
  db.setSetting('syncSettings', { enabled: true, startEnabled: true, peers: ['remote'] });
  db.setSetting('syncSecret', { pass: '不可继承' });
  db.setSetting('syncDeviceName', '不可继承');
  db.setSetting('settingsLocalDeviceId', '不可继承');
  const prior = await saveBeforeRestore(library);
  edit('备份正文');
  const item = db.fileSnapshotList()[0];
  const created = Date.now() - 21 * hour;
  db.query('UPDATE local_file_snapshots SET created_at=? WHERE id=?').run(created, item.id);
  const service = await StudyService.create(db);
  service.register(card.id);
  service.setEnabled(card.id, true);
  const session = service.start(card.parentId, 'cards');
  service.grade({
    sessionId: session.sessionId,
    token: session.item.token,
    revision: session.item.revision,
    rating: 3,
  });
  const study = repo => repo.query('select reps,due_at from review_cards where node_id=?').get(card.id);
  const before = study(db);
  const spare = Buffer.from('仍然在回收站');
  const spareId = sha(spare);
  fs.writeFileSync(join(library, 'assets', 'spare.bin'), spare);
  db.registerAsset({
    id: spareId,
    relativePath: 'spare.bin',
    mime: 'application/octet-stream',
    size: spare.length,
    filename: 'spare.bin',
  });
  assert.equal(db.trashUnusedAssets().moved, 1);
  const conflicts = join(root, 'source', 'sync', 'conflicts');
  fs.mkdirSync(conflicts, { recursive: true });
  fs.writeFileSync(join(conflicts, 'content-history.jsonl'), '{"title":"已裁决"}\n');
  fs.writeFileSync(join(conflicts, 'private.json'), 'do not include');
  const path = await make();
  assert.equal(study(db).reps, 1);
  assert.ok(path.endsWith('.kn'));
  const digest = sha(fs.readFileSync(path));
  edit('备份之后');
  assert.equal(db.getSetting('syncSecret').pass, '不可继承');
  db.close();
  fs.renameSync(join(root, 'source'), join(root, 'removed'));
  const pack = await extractLibraryPackage(path);
  const snapshot = pack.backupTime;
  try {
    const raw = new DatabaseSync(join(pack.libraryDir, 'library.sqlite'), { readOnly: true });
    try {
      assert.equal(
        raw
          .prepare(
            "select key from settings where key in ('backupSettings','syncSecret','syncDeviceName','settingsLocalDeviceId')",
          )
          .get(),
        undefined,
      );
    } finally {
      raw.close();
    }
    assert.equal(pack.retainedCount, 1);
  } finally {
    await pack.cleanup();
  }
  const now = snapshot + 30 * 24 * hour;
  t.mock.method(Date, 'now', () => now);
  const { created: entry } = await load(path);
  assert.equal(entry.syncEnabled, false);
  const dir = resolveLibraryPaths(data, entry).libraryDir;
  assert.deepEqual(fs.readdirSync(join(entry.path, 'sync', 'conflicts')), ['content-history.jsonl']);
  const restored = new Repository(dir);
  try {
    assert.equal(restored.getNode(card.id).content, '备份正文');
    assert.deepEqual(study(restored), before);
    assert.equal(restored.query('select count(*) n from review_log').get().n, 1);
    assert.equal(restored.getSetting('syncSettings').enabled, false);
    assert.equal(restored.getSetting('backupSettings').folder, '');
    assert.ok(!restored.getSetting('syncSecret'));
    assert.equal(restored.trashedAssets()[0].id, spareId);
    restored.restoreAsset(spareId);
    assert.deepEqual(fs.readFileSync(join(dir, 'assets', 'spare.bin')), spare);
    const old = restored.fileSnapshotList().find(row => row.id === item.id);
    assert.equal(old.createdAt, created);
    assert.equal(restored.fileSnapshotRestore(old).changed, true);
    assert.deepEqual(fs.readFileSync(join(dir, 'assets', id)), bytes);
  } finally {
    restored.close();
  }
  await validateSnapshot(join(entry.path, 'pre-restore', basename(prior)));
  const again = new Repository(dir);
  try {
    assert.equal(
      again.query('select paused_ms from local_file_snapshots where id=?').get(item.id).paused_ms,
      30 * 24 * hour,
    );
    Date.now.mock.mockImplementation(() => now + 3 * hour);
    assert.equal(
      again.fileSnapshotList().some(row => row.id === item.id),
      false,
    );
  } finally {
    again.close();
  }
  assert.equal(sha(fs.readFileSync(path)), digest);
});

test('只在选择或路径丢失时询问，保留旧目录、取消与跨库保护，失败后解锁', async t => {
  const { out, root, library, db } = await fixture(t);
  const slots = new Map();
  const owner = { isDestroyed: () => false, send() {} };
  let chosen = out,
    asked = 0,
    paused = 0,
    released = 0,
    invalid = false,
    sharedId = 'one';
  const ctx = {
    windows: {
      windowOf: () => owner,
      isWorkspaceWindow: () => true,
      pickDirectory: async () => {
        asked++;
        return chosen;
      },
      prepareSnapshotRestore: async () => ({
        assertValid() {
          if (invalid) throw Error('草稿失败');
        },
        cancel() {
          released++;
        },
      }),
    },
    current: () => ({
      id: 'one',
      sharedId,
      name: '测试',
      library,
      locations: {
        trash: join(root, 'source', 'trash'),
        conflicts: join(root, 'source', 'sync', 'conflicts'),
        journal: join(root, 'state', 'pending-backups'),
      },
    }),
    call: async (kind, { key, value }) => (kind === 'settingGet' ? db.getSetting(key) : db.setSetting(key, value)),
    snapshot: fn => fn(),
    paused: async (id, fn) => {
      paused++;
      return fn();
    },
  };
  const bind = () => registerBackupIpc({ handle: (name, fn) => slots.set(name, fn) }, ctx);
  const run = async () => (await slots.get('backup:now')({ sender: owner })).result;
  bind();
  const first = await run();
  assert.ok(first.ok);
  bind();
  const second = await run();
  assert.ok(second.ok);
  assert.notEqual(first.path, second.path);
  assert.equal(asked, 1);
  assert.equal(paused, 2);
  assert.equal(released, 2);
  const previous = join(root, 'previous');
  fs.renameSync(out, previous);
  chosen = undefined;
  assert.ok((await run()).cancelled);
  assert.equal(asked, 2);
  assert.equal(fs.existsSync(out), false);
  chosen = join(root, 'new');
  fs.mkdirSync(chosen);
  invalid = true;
  await assert.rejects(run(), /草稿失败/);
  assert.equal(released, 3);
  assert.deepEqual(fs.readdirSync(chosen), []);
  invalid = false;
  assert.ok((await run()).ok);
  assert.equal(asked, 3);
  assert.equal(fs.readdirSync(previous).length, 2);
  ctx.windows.pickDirectory = async () => {
    sharedId = 'two';
    return previous;
  };
  await assert.rejects(slots.get('backup:choose')({ sender: owner }), /切换/);
  assert.equal(db.getSetting('backupSettings').folder, chosen);
});


async function backupIpcHarness(t, onPhase = () => {}) {
  const { out, root, library, db } = await fixture(t);
  const slots = new Map();
  const events = [];
  const settingWrites = [];
  const cancellations = [];
  const owner = {
    isDestroyed: () => false,
    send(channel, id, phase) {
      events.push({ channel, id, phase });
      onPhase(phase, id);
    },
  };
  const other = { isDestroyed: () => false, send() {} };
  const ctx = {
    windows: {
      windowOf: sender => (sender === other ? other : owner),
      isWorkspaceWindow: () => true,
      pickDirectory: async () => out,
      prepareSnapshotRestore: async () => ({ assertValid() {}, cancel() {} }),
    },
    current: () => ({
      id: 'one',
      sharedId: 'one',
      name: '测试',
      library,
      locations: {
        trash: join(root, 'source', 'trash'),
        conflicts: join(root, 'source', 'sync', 'conflicts'),
        journal: join(root, 'state', 'pending-backups'),
      },
    }),
    call: async (kind, { key, value }) => {
      if (kind === 'settingGet') return db.getSetting(key);
      settingWrites.push({ key, value });
      return db.setSetting(key, value);
    },
    snapshot: fn => fn(),
    paused: async (id, fn) => fn(),
  };
  registerBackupIpc({ handle: (name, fn) => slots.set(name, fn) }, ctx);
  const cancel = (sender, taskId) => {
    const value = slots.get('backup:cancel')({ sender }, taskId);
    cancellations.push(Promise.resolve(value));
    return value;
  };
  return {
    out,
    root,
    library,
    db,
    owner,
    other,
    events,
    settingWrites,
    cancellations,
    cancel,
    now: taskId => slots.get('backup:now')({ sender: owner }, taskId),
  };
}

test('备份按任务号回报 copy/pack/publish，pack 与 publish 拒绝取消', async t => {
  let hook = () => {};
  const h = await backupIpcHarness(t, (phase, id) => hook(phase, id));
  const initial = { enabled: false, folder: h.out, lastAt: 1000, path: '/old.kn' };
  h.db.setSetting('backupSettings', initial);
  const taskId = 'task-phases';
  hook = (phase, id) => {
    assert.equal(id, taskId);
    if (phase === 'copy') {
      h.cancel(h.other, taskId);
      h.cancel(h.owner, 'expired-task');
    } else if (phase === 'pack' || phase === 'publish') {
      h.cancel(h.owner, taskId);
      h.cancel(h.other, taskId);
    }
  };
  const response = await h.now(taskId);
  assert.equal(response.result.ok, true);
  assert.equal(response.result.cancelled, undefined);
  assert.deepEqual(await Promise.all(h.cancellations), [false, false, false, false, false, false]);
  assert.deepEqual(
    h.events.map(event => [event.channel, event.id, event.phase]),
    [
      ['backup:phase', taskId, 'copy'],
      ['backup:phase', taskId, 'pack'],
      ['backup:phase', taskId, 'publish'],
    ],
  );
  assert.equal(await h.cancel(h.owner, taskId), false);
  assert.equal(fs.readdirSync(h.out).length, 1);
  assert.ok(fs.existsSync(response.result.path));
});

test('copy 阶段取消无输出且不写状态，重试成功并拒绝 pack/publish 取消', async t => {
  let hook = () => {};
  const h = await backupIpcHarness(t, (phase, id) => hook(phase, id));
  const initial = { enabled: false, folder: h.out, lastAt: 1000, path: '/old.kn' };
  h.db.setSetting('backupSettings', initial);
  const taskId = 'task-copy';
  let requested = false;
  hook = (phase, id) => {
    if (phase !== 'copy' || id !== taskId || requested) return;
    requested = true;
    h.cancel(h.owner, taskId);
    h.cancel(h.owner, taskId);
  };
  const response = await h.now(taskId);
  assert.equal(response.result.ok, false);
  assert.equal(response.result.cancelled, true);
  assert.ok(!response.result.path);
  assert.deepEqual(await Promise.all(h.cancellations), [true, false]);
  assert.deepEqual(fs.readdirSync(h.out), []);
  const journal = join(h.root, 'state', 'pending-backups');
  if (fs.existsSync(journal)) assert.deepEqual(fs.readdirSync(journal), []);
  assert.deepEqual(h.db.getSetting('backupSettings'), initial);
  assert.deepEqual(h.settingWrites, []);
  assert.deepEqual(h.events.map(event => event.phase), ['copy']);
  assert.equal(await h.cancel(h.owner, taskId), false);

  h.events.length = 0;
  h.cancellations.length = 0;
  const retryId = 'task-retry';
  const phaseCancels = [];
  hook = phase => {
    if (phase === 'pack' || phase === 'publish') {
      phaseCancels.push(h.cancel(h.owner, retryId));
      phaseCancels.push(h.cancel(h.other, retryId));
    }
  };
  const retry = await h.now(retryId);
  assert.equal(retry.result.ok, true);
  assert.equal(retry.result.cancelled, undefined);
  assert.deepEqual(await Promise.all(phaseCancels), [false, false, false, false]);
  assert.deepEqual(
    h.events.map(event => [event.channel, event.id, event.phase]),
    [
      ['backup:phase', retryId, 'copy'],
      ['backup:phase', retryId, 'pack'],
      ['backup:phase', retryId, 'publish'],
    ],
  );
  assert.equal(fs.readdirSync(h.out).length, 1);
  assert.ok(fs.existsSync(retry.result.path));
  assert.equal(h.db.getSetting('backupSettings').path, retry.result.path);
  assert.ok(h.db.getSetting('backupSettings').lastAt > initial.lastAt);
  assert.equal(h.settingWrites.length, 1);
});

test('生成时锁住主库和历史库，失败不发布、不覆盖已完成包，校验失败不登记', async t => {
  const { out, db, library, make, load, state } = await fixture(t);
  const path = await make();
  const original = fs.readFileSync(path);
  const other = new DatabaseSync(join(library, 'history.sqlite'));
  let called = 0;
  db.db.exec('PRAGMA busy_timeout=0');
  try {
    await assert.rejects(
      make(() => {
        if (++called !== 3) return;
        assert.throws(() => db.db.exec('BEGIN IMMEDIATE'), /locked/);
        assert.throws(() => other.exec('BEGIN IMMEDIATE'), /locked/);
        throw Error('cancelled');
      }),
      /cancelled/,
    );
    other.exec('BEGIN IMMEDIATE;ROLLBACK');
    db.db.exec('BEGIN IMMEDIATE;ROLLBACK');
  } finally {
    other.close();
  }
  assert.deepEqual(fs.readdirSync(out), [basename(path)]);
  assert.deepEqual(fs.readFileSync(path), original);
  const broken = join(out, 'broken.kn');
  fs.writeFileSync(broken, original.subarray(0, original.length - 12));
  const before = readLibraryRegistry(state).libraries.length;
  await assert.rejects(load(broken));
  assert.equal(readLibraryRegistry(state).libraries.length, before);
  await assert.rejects(
    writeBackupPackage(library, '测试', library, () => {}),
    /之外/,
  );
});

test('不同时间点的主库和历史库各自摘要正确也拒绝登记，原备份仍可导入', async t => {
  const { db, card, make, load, state } = await fixture(t);
  const prior = await extractLibraryPackage(await make());
  t.after(prior.cleanup);
  const service = await StudyService.create(db);
  service.register(card.id);
  service.setEnabled(card.id, true);
  const s = service.start(card.parentId, 'cards');
  service.grade({ sessionId: s.sessionId, token: s.item.token, revision: s.item.revision, rating: 3 });
  const good = await make();
  const later = await extractLibraryPackage(good);
  t.after(later.cleanup);
  const hist = join(later.libraryDir, 'history.sqlite');
  fs.copyFileSync(join(prior.libraryDir, 'history.sqlite'), hist);
  const file = join(later.rootDir, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(file, 'utf8'));
  const earlier = sha(fs.readFileSync(hist));
  assert.notEqual(earlier, manifest.historySha256);
  manifest.historySha256 = earlier;
  fs.writeFileSync(file, JSON.stringify(manifest));
  const count = readLibraryRegistry(state).libraries.length;
  await assert.rejects(load(later.rootDir), /不匹配/);
  assert.equal(readLibraryRegistry(state).libraries.length, count);
  assert.ok((await load(good)).created.id);
});

test('旧目录副本独立导入保留参数与原件，新包保留同卡分叉和未采用一方的附件', async t => {
  const { ContentJournal, writeSnapshot } = require('../dist/storage-test.cjs');
  const { root, library, db, make, load, data, peers } = await fixture(t);
  db.setSetting('studySettings', { readingPerDay: 39 });
  const deck = {
    id: '10',
    parentId: null,
    sourceId: null,
    kind: 'folder',
    title: '目录',
    content: '',
    answer: '',
    anchor: null,
    position: 1,
  };
  const card = { ...deck, id: '11', parentId: '10', kind: 'cloze', title: '题', content: '旧正文', answer: '旧答案' };
  db.importData([deck, card], 'snapshot-fixture');
  const original = await writeSnapshot(library, join(root, 'legacy'));
  const hash = sha(fs.readFileSync(join(original, 'library', 'library.sqlite')));
  const replica = await load(original);
  const other = new Repository(resolveLibraryPaths(data, replica.created).libraryDir);
  peers.push(other);
  assert.equal(other.getSetting('studySettings').readingPerDay, 39);
  assert.equal(sha(fs.readFileSync(join(original, 'library', 'library.sqlite'))), hash);
  const bytes = Buffer.from('冲突附件');
  const id = sha(bytes);
  for (const repo of [db, other]) {
    fs.mkdirSync(join(repo.dataDir, 'assets'), { recursive: true });
    fs.writeFileSync(join(repo.dataDir, 'assets', id), bytes);
    repo.registerAsset({
      id,
      relativePath: id,
      mime: 'application/octet-stream',
      size: bytes.length,
      filename: 'conflict.bin',
    });
  }
  const a = new ContentJournal(db),
    b = new ContentJournal(other);
  a.captureDirty();
  b.captureDirty();
  function edit(repo, content) {
    repo.save({ id: '11', revision: repo.getNode('11').revision, content, answer: '答案' });
  }
  edit(db, '甲端保留正文');
  edit(other, '乙端版本 ![[asset:' + id + ']]');
  a.captureDirty();
  a.receive(b.captureDirty());
  assert.notEqual(a.apply('11').status, 'applied');
  const versions = journal =>
    journal
      .listConflicts()
      .find(x => x.nodeId === '11')
      .versions.map(v => v.id)
      .sort();
  const initial = versions(a);
  assert.equal(initial.length, 2);
  const result = await load(await make());
  const restored = new Repository(resolveLibraryPaths(data, result.created).libraryDir);
  try {
    assert.deepEqual(versions(new ContentJournal(restored)), initial);
    assert.deepEqual(fs.readFileSync(join(restored.dataDir, 'assets', id)), bytes);
    assert.deepEqual(versions(a), initial);
  } finally {
    restored.close();
  }
});

test('异常退出只回收本机记录匹配的暂存目录，磁盘写满不破坏上次备份', async t => {
  const { spawnSync } = require('node:child_process');
  const { root, library, out } = await fixture(t);
  const locations = {
    trash: join(root, 'source', 'trash'),
    conflicts: join(root, 'source', 'sync', 'conflicts'),
    journal: join(root, 'journal'),
  };
  const make = () => writeBackupPackage(library, '中断验证', out, () => {}, locations);
  const prior = await make();
  const digest = sha(fs.readFileSync(prior));
  const child = spawnSync(
    process.execPath,
    [
      '-e',
      `
    const {writeBackupPackage}=require('./dist/storage-test.cjs');
    const [library,out,locations]=process.argv.slice(1);
    let step=0;
    writeBackupPackage(library,'中断验证',out,()=>{if(++step===3)process.exit(31)},JSON.parse(locations))
      .catch(e=>{console.error(e);process.exitCode=1});
  `,
      library,
      out,
      JSON.stringify(locations),
    ],
    { windowsHide: true, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(child.status, 31, child.stderr);
  const [interrupted] = fs.readdirSync(locations.journal);
  const orphan = join(out, interrupted);
  assert.ok(fs.existsSync(orphan));
  const unknown = join(out, '.kn-backup-' + require('node:crypto').randomUUID());
  fs.mkdirSync(unknown);
  fs.writeFileSync(join(unknown, 'owner.json'), '{}');
  const io = require('node:fs/promises');
  const write = io.writeFile;
  const injected = t.mock.method(io, 'writeFile', async (file, ...args) => {
    if (basename(file) === 'manifest.json') throw Object.assign(Error('ENOSPC'), { code: 'ENOSPC' });
    return write(file, ...args);
  });
  await assert.rejects(make(), /ENOSPC/);
  injected.mock.restore();
  assert.equal(fs.existsSync(orphan), false);
  assert.ok(fs.existsSync(unknown));
  assert.equal(sha(fs.readFileSync(prior)), digest);
  assert.deepEqual(fs.readdirSync(locations.journal), []);
  assert.ok(fs.existsSync(await make()));
});

for(const force of [false,true])test((force?'含冲突的强制同步前存档':'普通旧快照')+'独立取回一张卡和附件，主库其余数据不变',async t=>{
 const {ContentJournal,writeSnapshot,createArchive,unpackArchive,restoreSnapshot,exportSelectedCardsToDirectory,exportLibraryPackage,mergeLibraryIntoRepository}=require('../dist/storage-test.cjs');
 const {root,library,db,make,load,data,peers,card}=await fixture(t);
 const deck={id:'10',parentId:null,sourceId:null,kind:'folder',title:'目录',content:'',answer:'',anchor:null,position:1};
 db.importData([deck,{...deck,id:'11',parentId:'10',kind:'cloze',title:'目标',content:'原稿',answer:'旧答案'}],'selective');
 const bytes=Buffer.from('待取回的文件'),id=sha(bytes),text='取回内容 ![[asset:'+id+']]';
 function asset(repo){
  fs.mkdirSync(join(repo.dataDir,'assets'),{recursive:true});
  fs.writeFileSync(join(repo.dataDir,'assets',id),bytes);
  repo.registerAsset({id,relativePath:id,mime:'application/octet-stream',size:bytes.length,filename:'找回.bin'});
 }
 function edit(repo,content){repo.save({id:'11',revision:repo.getNode('11').revision,content,answer:'答案'})}
 const open=dir=>{const repo=new Repository(dir);peers.push(repo);return repo};
 const independent=async source=>resolveLibraryPaths(data,(await load(source)).created).libraryDir;
 const journal=new ContentJournal(db);
 let source,version;
 if(force){
  const other=open(await independent(await writeSnapshot(library,join(root,'peer'))));
  asset(db);asset(other);
  const remote=new ContentJournal(other);
  journal.captureDirty();remote.captureDirty();
  edit(db,'主库现稿');edit(other,text);
  journal.captureDirty();journal.receive(remote.captureDirty());
  assert.notEqual(journal.apply('11').status,'applied');
  version=await createArchive(library,'force');
  const heads=journal.inspect('11').heads;
  journal.choose('11',heads.map(x=>x.id),heads.find(x=>x.value.content==='主库现稿').id);
  journal.apply('11');
  assert.equal(journal.listConflicts().length,0);
  source=await make();
 }else{
  asset(db);edit(db,text);
  source=await writeSnapshot(library,join(root,'legacy'));
  edit(db,'主库现稿');
 }
 fs.renameSync(join(library,'assets',id),join(root,'held-original.bin'));
 const before=db.getNode('11'),unrelated=db.getNode(card.id);
 const originalIds=()=>db.query('SELECT id FROM nodes ORDER BY id').all().map(x=>x.id);
 const ids=originalIds();
 const path=await independent(source);
 if(force)await unpackArchive(path,version.id,async(folder,extras,v)=>restoreSnapshot(folder,path,async()=>{},undefined,undefined,v));
 const copy=open(path);
 if(force){
  const local=new ContentJournal(copy),heads=local.inspect('11').heads;
  assert.equal(heads.length,2);
  local.choose('11',heads.map(x=>x.id),heads.find(x=>x.value.content===text).id);
  local.apply('11');
  assert.equal(local.listConflicts().length,0);
 }
 assert.equal(copy.getNode('11').content,text);
 const stage=join(root,'picked');
 assert.equal(exportSelectedCardsToDirectory(copy,['11'],stage).cards,1);
 const file=await exportLibraryPackage(stage,'取回',join(root,'picked.kn'));
 const pack=await extractLibraryPackage(file);
 try{
  assert.deepEqual(originalIds(),ids);
  assert.deepEqual(db.getNode('11'),before);
  assert.deepEqual(db.getNode(card.id),unrelated);
  assert.equal(journal.listConflicts().length,0);
  assert.equal(fs.existsSync(join(library,'assets',id)),false);
  assert.equal(mergeLibraryIntoRepository(db,pack.libraryDir,'取回').cards,1);
 }finally{await pack.cleanup()}
 assert.deepEqual(db.getNode('11'),before);
 assert.deepEqual(db.getNode(card.id),unrelated);
 const found=originalIds().filter(key=>!ids.includes(key)).map(key=>db.getNode(key)).filter(x=>x.content===text);
 assert.equal(found.length,1);
 assert.notEqual(found[0].id,'11');
 const ref=db.query('SELECT asset_id FROM node_assets WHERE node_id=?').get(found[0].id);
 assert.equal(ref.asset_id,id);
 assert.deepEqual(fs.readFileSync(join(library,'assets',ref.asset_id)),bytes);
});
test('脱离源库只用整库包重开，24 小时后仍能从日常存档取回更早的正文、关系、附件和评分',async t=>{
 const {watchArchives,versions,archiveRoot,unpackArchive,restoreSnapshot,CardRelations}=require('../dist/storage-test.cjs');
 const {root,library,db,make,load,data,card,edit,peers,out}=await fixture(t);
 const asset=name=>{
  const bytes=Buffer.from(name),id=sha(bytes);
  fs.mkdirSync(join(library,'assets'),{recursive:true});
  fs.writeFileSync(join(library,'assets',id),bytes);
  db.registerAsset({id,relativePath:id,mime:'application/octet-stream',size:bytes.length,filename:name+'.bin'});
  return {id,bytes,ref:name+' ![[asset:'+id+']]'};
 };
 const older=asset('存档稿');
 edit(older.ref);
 let clock=Date.now()+10000;
 const study=await StudyService.create(db,()=>clock);
 study.register(card.id);study.setEnabled(card.id,true);
 const session=study.start(null,'cards');
 study.grade({sessionId:session.sessionId,token:session.item.token,revision:session.item.revision,rating:3});
 const state=repo=>({
  content:repo.getNode(card.id).content,
  schedule:repo.query('SELECT due_at,reps,stage,stability,difficulty FROM review_cards WHERE node_id=?').get(card.id),
  ratings:repo.query('SELECT event_id,reviewed_at,rating,undone_at FROM review_log WHERE node_id=?').all(card.id),
  relations:repo.query('SELECT parent_id,child_id,kind FROM card_relations ORDER BY parent_id,child_id').all(),
  references:repo.query('SELECT asset_id FROM node_assets WHERE node_id=?').all(card.id)
 });
 const prior=state(db),errors=[];
 await watchArchives(library,(_,e)=>errors.push(e))();
 assert.deepEqual(errors,[]);
 const [version]=await versions(archiveRoot(library));
 assert.equal(version.reason,'daily');
 assert.deepEqual(fs.readdirSync(out),[]);
 clock+=60000;
 study.undo();
 const linked=db.create({parentId:card.parentId,kind:'topic',title:'存档后关联'}).node;
 new CardRelations(db).addRelated(card.id,linked.id);
 const newer=asset('导出稿');
 edit(newer.ref);
 const latest=state(db);
 assert.ok(latest.ratings[0].undone_at);
 assert.equal(latest.relations.length,prior.relations.length+1);
 const file=await make();
 db.close();
 fs.renameSync(join(root,'source'),join(root,'disconnected'));
 const restored=resolveLibraryPaths(data,(await load(file)).created).libraryDir;
 const open=()=>{const repo=new Repository(restored);peers.push(repo);return repo};
 let repo=open();
 assert.deepEqual(state(repo),latest);
 assert.deepEqual(fs.readFileSync(join(restored,'assets',newer.id)),newer.bytes);
 assert.ok(repo.fileSnapshotList().length);
 repo.close();
 const later=Date.now()+26*hour;
 t.mock.method(Date,'now',()=>later);
 repo=open();
 assert.deepEqual(repo.fileSnapshotList(),[]);
 assert.deepEqual(state(repo),latest);
 repo.close();
 await unpackArchive(restored,version.id,async (folder,extras,v)=>restoreSnapshot(folder,restored,async()=>{},undefined,undefined,v));
 repo=open();
 assert.deepEqual(state(repo),prior);
 assert.deepEqual(fs.readFileSync(join(restored,'assets',older.id)),older.bytes);
 assert.deepEqual(repo.fileSnapshotList(),[]);
});
