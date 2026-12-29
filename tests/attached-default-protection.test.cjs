const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Worker } = require('node:worker_threads');
const path = require('node:path');
const { Repository, DatabaseClient, openLibraryV48 } = require('../dist/storage-test.cjs');

function tempDir(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}
function add(db, parentId, kind, title, extra = {}) {
  return db.create({ kind, parentId, title, content: kind === 'folder' ? undefined : '正文', answer: kind === 'cloze' ? '答案' : '', ...extra }).node;
}

test('附属默认文件夹「日记」「恢复」不可改名、移动或调整同级顺序', t => {
  const dir = tempDir('kn-attached-protect-');
  const db = new Repository(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const home = db.ensureDefaultFolder();
  const diary = add(db, home, 'folder', '日记');
  const recover = add(db, home, 'folder', '恢复');
  const plain = add(db, home, 'folder', '普通子文件夹');
  const plain2 = add(db, home, 'folder', '普通子文件夹二');
  const other = add(db, null, 'folder', '其他文件夹');
  const rootDiary = add(db, null, 'folder', '日记');
  const card = add(db, diary.id, 'topic', '日记卡');

  for (const folder of [diary, recover]) {
    assert.throws(() => db.rename(folder.id, '改名'), /默认文件夹不能重命名/);
    assert.throws(() => db.move(folder.id, other.id), /默认文件夹不能移动/);
    assert.throws(() => db.move(folder.id, null), /默认文件夹不能移动/);
    assert.throws(() => db.placeSiblings(home, [folder.id], plain.id, false), /默认文件夹不能移动/);
    assert.equal(db.getNode(folder.id).title, folder.title);
    assert.equal(db.getNode(folder.id).parentId, home);
  }
  // 待办默认文件夹本身同样受保护。
  assert.throws(() => db.rename(home, '改名'), /默认文件夹不能重命名/);
  assert.throws(() => db.move(home, other.id), /默认文件夹不能移动/);
  assert.throws(() => db.placeSiblings(null, [home], other.id, false), /默认文件夹不能移动/);
  // 普通子文件夹、根级同名文件夹与附属文件夹内卡片不受影响。
  db.rename(plain.id, '改名后');
  assert.equal(db.getNode(plain.id).title, '改名后');
  db.rename(rootDiary.id, '根日记');
  assert.equal(db.getNode(rootDiary.id).title, '根日记');
  db.rename(card.id, '改名卡');
  assert.equal(db.getNode(card.id).title, '改名卡');
  db.move(card.id, plain.id);
  assert.equal(db.getNode(card.id).parentId, plain.id);
  db.move(plain2.id, other.id);
  assert.equal(db.getNode(plain2.id).parentId, other.id);
  // 同父级普通文件夹之间仍可调整顺序，附属默认文件夹保持在默认文件夹下。
  db.move(plain2.id, home);
  const order = db.placeSiblings(home, [plain2.id], plain.id, false);
  assert.ok(order.some(item => item.id === plain2.id));
  assert.equal(db.getNode(diary.id).parentId, home);
  assert.equal(db.getNode(recover.id).parentId, home);
});

test('Worker 入口同样拒绝附属默认文件夹改名与移动', async t => {
  const dir = tempDir('kn-attached-protect-worker-');
  const libraryDir = join(dir, 'db');
  const { repository: initDb } = await openLibraryV48(libraryDir, join(dir, 'backup'), Date.now());
  initDb.close();
  const client = new DatabaseClient(
    new Worker(path.resolve(__dirname, '../dist/worker.cjs'), {
      workerData: { libraryDir, expectedSchema: 48, locale: 'zh-CN' },
    }),
    () => {},
  );
  t.after(async () => {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await client.ready;
  const request = (action, payload) => client.request(action, payload);
  const home = 'folder:unfiled';
  const diary = (await request('create', { kind: 'folder', parentId: home, title: '日记' })).node;
  const recover = (await request('create', { kind: 'folder', parentId: home, title: '恢复' })).node;
  const target = (await request('create', { kind: 'folder', parentId: null, title: '目标文件夹' })).node;
  for (const folder of [diary, recover]) {
    await assert.rejects(request('rename', { id: folder.id, title: '新名字' }), /默认文件夹不能重命名/);
    await assert.rejects(request('move', { id: folder.id, parentId: target.id }), /默认文件夹不能移动/);
    await assert.rejects(
      request('moveCards', { ids: [folder.id], parentId: target.id, includeFolders: true }),
      /默认文件夹不能移动/,
    );
  }
  assert.equal((await request('get', { id: diary.id })).title, '日记');
  assert.equal((await request('get', { id: recover.id })).title, '恢复');
  assert.equal((await request('get', { id: recover.id })).parentId, home);
});
