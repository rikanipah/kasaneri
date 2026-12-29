/** 隔离回归：合成小安卓包经强制接收通道落到真实临时库，验证代次回读、转换后分发包一致与并发显式 adopt 不假成功。 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createHash, randomUUID } = require('node:crypto');
const {
  openLibraryV48,
  createRestoreChannel,
  distributeRestore,
  restoreSnapshot,
  packDirectoryToZipStream,
  Repository,
} = require('../dist/storage-test.cjs');

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const blockSize = 512 * 1024;

function card(id, kind, folderId) {
  const now = Date.now() - 60000;
  const origin = { read: 1, later: 1, sort: 1, paused: false };
  return {
    id,
    kind,
    title: '标题' + id,
    content: '测试正文',
    answer: '',
    priority: 5,
    revision: 1,
    folderId,
    parentId: folderId,
    enabled: false,
    readingEnabled: true,
    readingOrigin: origin,
    dueAt: now,
    readingDueAt: now,
    readingIntervalMs: 86400000,
    readingReps: 0,
    buriedUntil: 0,
    stage: 0,
    state: {},
    tags: [],
    lapses: 0,
  };
}

/** 对照 tests/android-library.test.cjs 的安卓导出包布局，仅生成隔离合成小包。 */
async function androidPackage(root, prepare = () => {}) {
  const bytes = Buffer.from('%PDF-1.4\n% synthetic android asset\n%%EOF');
  const asset = digest(bytes);
  const folderId = 'folder:test';
  const deckId = 'review-deck:qa';
  const dir = join(root, 'android-src');
  const file = join(root, 'android.kn');
  fs.mkdirSync(join(dir, 'assets'), { recursive: true });
  const a = { ...card('a', 'topic', folderId), tags: ['中文'], content: '原件 ![[asset:' + asset + ']]' };
  const b = {
    ...card('b', 'material', folderId),
    parentId: 'a',
    systemFolderId: 'system-folder:qa',
    readingPoints: [{ id: 'p', name: '段落', section: 'question', ranges: [{ start: 0, end: 2 }] }],
  };
  const c = { ...card('c', 'cloze', folderId), deckId, enabled: true, readingEnabled: false, answer: a.content };
  const snapshot = {
    cards: [b, a, c],
    priorityScale: 'ascending-v1',
    folders: [{ id: folderId, title: '合成', position: 1, parentId: 'folder:unfiled' }],
    decks: [{ id: deckId, title: '牌组', position: 1, parentId: null }],
    systemFolders: [{ id: 'system-folder:qa', title: '体系', position: 1, parentId: null }],
    settings: { readingPerDay: 39, syncSecret: '不可带入' },
    deckSettings: { [deckId]: { newPerDay: 12 } },
    relations: [{ parentId: 'b', childId: 'a', kind: 'related' }],
    prerequisites: [{ dependentId: 'b', prerequisiteId: 'a' }],
    logs: [],
    readingLogs: [],
  };
  const grades = [];
  prepare(snapshot, grades);
  const raw = JSON.stringify(snapshot);
  const events = JSON.stringify(grades);
  const meta = { format: 'kn-android-2', name: '合成安卓库', snapshot: digest(raw), reviews: digest(events) };
  fs.writeFileSync(join(dir, 'assets', asset), bytes);
  for (const [key, body] of Object.entries({ snapshot: raw, reviews: events, manifest: JSON.stringify(meta) }))
    fs.writeFileSync(join(dir, key + '.json'), body);
  await packDirectoryToZipStream(dir, file);
  return { file, asset };
}

/** 合成一条合法的强制基准 offer：generation 必须等于 sha256(source + ':' + uses)。 */
function forceOffer(sharedId, zip, extra = {}) {
  const source = createHash('sha256').update('android-source:' + sharedId).digest('hex');
  const uses = 1;
  const generation = createHash('sha256').update(source + ':' + uses).digest('hex');
  return {
    sharedId,
    generation,
    source,
    uses,
    parents: [null],
    force: true,
    size: zip.length,
    digest: digest(zip),
    initiatorName: '安卓端',
    createdAt: Date.now() - 1000,
    ...extra,
  };
}

function blockReader(offer, zip) {
  const stable = JSON.stringify(offer);
  return async offset => ({ offer: JSON.parse(stable), bytes: zip.subarray(offset, offset + blockSize).toString('base64') });
}

async function freshLibrary(root, name) {
  const dir = join(root, name, 'library');
  const { repository } = await openLibraryV48(dir, join(root, 'upgrades'), Date.now());
  repository.close();
  return dir;
}

test('合成安卓包经强制接收通道落到临时库：回读代次与转换后分发包摘要/大小一致', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-android-force-receive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const { file, asset } = await androidPackage(root);
  const androidZip = fs.readFileSync(file);
  const sharedId = randomUUID();
  const offer = forceOffer(sharedId, androidZip);
  const read = blockReader(offer, androidZip);
  const targetDir = await freshLibrary(root, 'target');
  const failures = [];
  let applied = null;
  const checks = [];
  const channel = createRestoreChannel(
    () => targetDir,
    async (id, received) => {
      applied = received;
      assert.equal(id, sharedId);
      assert.equal(received.offer.generation, offer.generation);
      // 转换后的分发包摘要/大小必须对应实际落盘的转换包，而不是安卓原包。
      assert.equal(received.offer.digest, digest(fs.readFileSync(received.zip)));
      assert.equal(received.offer.size, fs.statSync(received.zip).size);
      received.check();
      await restoreSnapshot(received.folder, targetDir, async () => {}, distributeRestore(id, received));
    },
    error => failures.push(error),
  );
  const check = commit => checks.push(commit === true);
  assert.equal(await channel.receive(sharedId, null, read, check, { adopt: true }), true);
  assert.deepEqual(failures, []);
  assert.ok(applied);
  assert.equal(checks.at(-1), true, '落库前必须经 check(true) 确认');
  assert.equal(checks.filter(Boolean).length, 1);
  assert.equal(digest(fs.readFileSync(file)), digest(androidZip), '安卓原包不得被改写');

  // 回读代次：目标库本地恢复代次与分发记录一致，卡片与附件来自合成安卓包。
  const repo = new Repository(targetDir);
  try {
    assert.equal(repo.getSetting('localRestoreGeneration'), offer.generation);
    assert.equal(repo.getNode('b').parentId, 'a');
    assert.match(repo.getNode('a').content, /!\[\[asset:/);
    assert.equal(repo.getAsset(asset).mime, 'application/pdf');
    assert.equal(repo.query('SELECT count(*) n FROM node_assets').get().n, 2);
    assert.equal(repo.query('SELECT folder_id FROM system_cards').get().folder_id, 'system-folder:qa');
  } finally {
    repo.close();
  }

  // 转换后分发包：recovery.json 声明的摘要/大小与实际 recovery.zip 一致，且不同于安卓原包。
  const recoveryZip = fs.readFileSync(join(targetDir, 'recovery.zip'));
  const recovery = JSON.parse(fs.readFileSync(join(targetDir, 'recovery.json'), 'utf8'));
  assert.equal(recovery.generation, offer.generation);
  assert.equal(recovery.sharedId, sharedId);
  assert.equal(recovery.digest, digest(recoveryZip));
  assert.equal(recovery.size, recoveryZip.length);
  assert.equal(recovery.digest, applied.offer.digest);
  assert.equal(recovery.size, applied.offer.size);
  assert.notEqual(recovery.digest, digest(androidZip));

  // 经发送通道回读该代次：inspect 与分块读取均返回转换后的 offer，块字节摘要与大小一致。
  const sender = createRestoreChannel(
    () => targetDir,
    async () => assert.fail('发送端不应接收恢复'),
    error => failures.push(error),
  );
  const inspected = await sender.read(sharedId, offer.generation, null, 0, {
    inspect: true,
    adopt: true,
    permitted: () => true,
  });
  assert.equal(inspected.offer.generation, offer.generation);
  assert.equal(inspected.offer.digest, recovery.digest);
  assert.equal(inspected.offer.size, recovery.size);
  assert.equal(inspected.bytes, '');
  const chunks = [];
  for (let offset = 0; offset < recovery.size; offset += blockSize) {
    const block = await sender.read(sharedId, offer.generation, null, offset, { adopt: true, permitted: () => true });
    assert.equal(block.offer.generation, offer.generation);
    assert.equal(block.offer.digest, recovery.digest);
    assert.equal(block.offer.size, recovery.size);
    chunks.push(Buffer.from(block.bytes, 'base64'));
  }
  const served = Buffer.concat(chunks);
  assert.equal(served.length, recovery.size);
  assert.equal(digest(served), recovery.digest);
  assert.deepEqual(failures, []);
});

test('同一资料库接收进行中时并发显式 adopt 立即失败，不返回假成功也不重复落库', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-android-force-adopt-race-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));
  const { file } = await androidPackage(root);
  const androidZip = fs.readFileSync(file);
  const sharedId = randomUUID();
  const offer = forceOffer(sharedId, androidZip);
  const read = blockReader(offer, androidZip);
  const targetDir = await freshLibrary(root, 'target');
  const gate = Promise.withResolvers();
  const firstRead = async (...args) => {
    await gate.promise;
    return read(...args);
  };
  let applies = 0;
  const failures = [];
  const channel = createRestoreChannel(
    () => targetDir,
    async (id, received) => {
      applies++;
      received.check();
      await restoreSnapshot(received.folder, targetDir, async () => {}, distributeRestore(id, received));
    },
    error => failures.push(error),
  );
  const first = channel.receive(sharedId, null, firstRead, () => {}, { adopt: true });
  // 首次接收已同步占用 busy，但尚未完成首个网络块读取。
  await assert.rejects(channel.receive(sharedId, null, read, () => {}, { adopt: true }), /已有导入任务正在进行/);
  assert.equal(applies, 0);
  // 非显式 adopt 的并发接收保持既有语义：直接返回 true，不重复应用。
  assert.equal(await channel.receive(sharedId, null, read, () => {}), true);
  assert.equal(applies, 0);
  gate.resolve();
  assert.equal(await first, true);
  assert.equal(applies, 1);
  assert.deepEqual(failures, []);
  const repo = new Repository(targetDir);
  try {
    assert.equal(repo.getSetting('localRestoreGeneration'), offer.generation);
    assert.equal(repo.getNode('b').parentId, 'a');
  } finally {
    repo.close();
  }
});


test('合成历史大库：强制接收 50275 条历史、525 条撤销及留存，再打开并核对普通同步回执', async t => {
  const root = fs.mkdtempSync(join(tmpdir(), 'kn-force-large-'));
  t.after(() => fs.rmSync(root, {recursive:true,force:true,maxRetries:4}));
  const {collectSyncOps, applySyncOps} = require('../dist/storage-test.cjs');
  const {file} = await androidPackage(root, (snapshot,grades) => {
    const c = snapshot.cards[2];
    c.enabled = false;
    c.retentionSource = 'review';
    c.tags.push('hold');
    for (let i = 0; i < 50275; i++) {
      const at = 1700000000000 + i;
      const eventId = 'anki:' + digest(String(i));
      const log = {nodeId:'c',reviewedAt:at,rating:3,undoneAt:i<525 ? at+1 : null};
      snapshot.logs.push({...log,eventId});
      grades.push({...log,id:eventId,kind:'fsrs',algorithmVersion:'anki:historical',beforeState:'null',afterState:'null',
        details:JSON.stringify({anki:{id:at,ease:3},note:'跨块😀 } , { 圆括号 [ ] '+ 'x'.repeat(96)})});
    }
  });
  assert.ok(fs.statSync(join(root,'android-src','reviews.json')).size > 16*1024*1024);
  const zip=fs.readFileSync(file), sharedId=randomUUID(), offer=forceOffer(sharedId,zip);
  const target=await freshLibrary(root,'large');
  const channel=createRestoreChannel(()=>target,async(id,received)=>{
    await restoreSnapshot(received.folder,target,async()=>{},distributeRestore(id,received));
  },err=>{throw err;});
  await channel.receive(sharedId,null,blockReader(offer,zip),()=>{},{adopt:true});
  const before=new Repository(target);
  try {
    assert.equal(before.getSetting('localRestoreGeneration'),offer.generation);
    assert.equal(before.query('SELECT count(*) n FROM hist.review_log').get().n,50275);
    assert.equal(before.query('SELECT count(undone_at) n FROM hist.review_log').get().n,525);
    assert.equal(before.reading.holdEvidence('c',true).status,'review');
  } finally {before.close();}
  const db=new Repository(target);
  try {
    const ids=[0,524,525,50274].map(i=>'anki:'+digest(String(i)));
    const rows=collectSyncOps(db,ids);
    assert.deepEqual(rows.map(x=>x.id).sort(),ids.sort());
    assert.equal(rows.filter(x=>x.undoneAt!=null).length,2);
    const result=applySyncOps(db,rows);
    assert.equal(result.applied,0);
    assert.equal(result.conflicts.length,0);
    assert.equal(db.query('SELECT count(*) n FROM hist.review_log').get().n,50275);
  } finally {db.close();}
});


test('安卓历史流：摘要错误、尾部垃圾、跨块截断与非法 UTF-8 不改变已登记库', async t => {
  const {importLibraryAsNew,readLibraryRegistry}=require('../dist/storage-test.cjs');
  const root=fs.mkdtempSync(join(tmpdir(),'kn-force-corrupt-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}));
  const {file}=await androidPackage(root);
  const state=join(root,'state'),data=join(root,'data'),src=join(root,'android-src');
  const {created}=await importLibraryAsNew(state,data,file,undefined,true);
  const original=readLibraryRegistry(state), main=join(created.path,'library','library.sqlite');
  const before=digest(fs.readFileSync(main));
  const meta=JSON.parse(fs.readFileSync(join(src,'manifest.json'),'utf8'));
  for(const [key,bytes] of Object.entries({digest:Buffer.from('[]'),trailing:Buffer.from('[]x'),
    broken:Buffer.from('['+' '.repeat(65535)+'{"id":"x"'),utf8:Buffer.from([91,123,34,255,34,58,49,125,93])})) {
    const copy=join(root,key+'.kn');
    fs.writeFileSync(join(src,'reviews.json'),bytes);
    fs.writeFileSync(join(src,'manifest.json'),JSON.stringify({...meta,reviews:key==='digest'?'0'.repeat(64):digest(bytes)}));
    await packDirectoryToZipStream(src,copy);
    await assert.rejects(importLibraryAsNew(state,data,copy,undefined,true),/未导入/);
    assert.deepEqual(readLibraryRegistry(state),original);
    assert.equal(digest(fs.readFileSync(main)),before);
  }
});
