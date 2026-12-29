'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const {
  Repository,
  RustSqliteConnection,
  RustStorageSession,
  getRustCore,
  inconsistentHistory,
  openLibraryV48,
  readSnapshotSchemaVersion,
} = require('../dist/storage-test.cjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

test('Stage 2b: Rust kn-storage-v48 opens fresh Schema 48 library and passes PC Repository interop', t => {
  const dir = makeTempDir('kn-rs-v48-fresh-');
  const trashDir = makeTempDir('kn-rs-v48-trash-');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(trashDir, { recursive: true, force: true });
  });

  const session = RustStorageSession.open(dir, true);
  assert.equal(session.schemaVersion, 48);
  assert.equal(session.ascendingTodoPriority, true);
  assert.ok(session.sqliteVersion.startsWith('3.'));

  const cloze = session.cardCreate({
    kind: 'cloze',
    parentId: 'folder:unfiled',
    title: 'Rust核心Schema48测试卡',
    content: '量子力学叠加态与双端统一内置SQLite验证',
    answer: '完全对齐Schema 48',
    priority: 7,
  });
  assert.equal(cloze.kind, 'cloze');
  assert.equal(cloze.priority, 7);

  const saved = session.cardSave({
    id: cloze.id,
    tags: ['rust', 'v48'],
    deferFts: true,
  });
  assert.deepEqual(saved.tags, ['rust', 'v48']);
  assert.equal(session.info().ftsUnindexed, 1);
  assert.equal(session.ftsFlush(10), 1);
  assert.equal(session.info().ftsUnindexed, 0);

  const search = session.browse({ query: '量子力学', scope: 'all', limit: 20 });
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0].id, cloze.id);

  const inv = session.assertInvariants();
  assert.equal(inv.ok, true, JSON.stringify(inv.violations));

  const plans = session.auditPlans();
  assert.ok(plans.length >= 5);
  for (const plan of plans) {
    assert.equal(plan.usesIndex, true, `${plan.name}: ${JSON.stringify(plan.plan)}`);
  }

  const backupFile = path.join(dir, 'online-backup.sqlite');
  session.backupMain(backupFile);
  assert.ok(fs.statSync(backupFile).size > 0);
  assert.equal(readSnapshotSchemaVersion(backupFile, true), 48);

  session.close();

  // 反向互读验收：桌面端 PC Repository 直接零迁移打开 Rust 初始化的 Schema 48 资料库
  const repo = new Repository(dir, trashDir);
  try {
    const readBack = repo.getNode(cloze.id);
    assert.ok(readBack, 'PC Repository 应能直接读出 Rust 创建的节点');
    assert.equal(readBack.title, 'Rust核心Schema48测试卡');
    assert.equal(readBack.priority, 7);
    const dbTags = repo
      .query('SELECT tag FROM node_tags WHERE node_id=? ORDER BY tag')
      .all(cloze.id)
      .map(r => r.tag);
    assert.deepEqual(dbTags, ['rust', 'v48']);
  } finally {
    repo.close();
  }
});

test('Stage 2b: Rust kn-storage-v48 reads PC Repository-created Schema 48 library with all invariants passing', async t => {
  const dir = makeTempDir('kn-pc-to-rs-v48-');
  const backupDir = makeTempDir('kn-pc-to-rs-backup-');
  const trashDir = makeTempDir('kn-pc-to-rs-trash-');
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(backupDir, { recursive: true, force: true });
    fs.rmSync(trashDir, { recursive: true, force: true });
  });

  let createdId = '';
  const opened = await openLibraryV48(dir, backupDir, Date.now(), trashDir);
  const repo = opened.repository;
  try {
    const folder = repo.create({ parentId: null, kind: 'folder', title: '数学体系' }).node;
    const topic = repo.create({
      parentId: folder.id,
      kind: 'topic',
      title: '微积分主题',
      content: '中值定理章节',
    }).node;
    const node = repo.create({
      parentId: topic.id,
      kind: 'cloze',
      title: '桌面创建卡片',
      content: '拉格朗日中值定理证明步骤',
      answer: '构造辅助函数应用罗尔定理',
    }).node;
    createdId = node.id;
  } finally {
    repo.close();
  }

  const session = RustStorageSession.open(dir, false);
  try {
    assert.equal(session.schemaVersion, 48);
    assert.equal(session.ascendingTodoPriority, true);
    const card = session.cardGet(createdId);
    assert.ok(card);
    assert.equal(card.title, '桌面创建卡片');
    assert.equal(session.browse({ query: '拉格朗日', scope: 'review' }).items.length, 1);
    const inv = session.assertInvariants();
    assert.equal(inv.ok, true, JSON.stringify(inv.violations));
    const outline = session.treeOutline('todo');
    assert.ok(outline.some(c => c.title === '数学体系'));
  } finally {
    session.close();
  }
});

test('Stage 2b: mismatched library/history pair with live -wal is rejected with 0-byte mutation', t => {
  const dir = makeTempDir('kn-rs-mismatch-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const session = RustStorageSession.open(dir, true);
  session.cardCreate({ kind: 'topic', parentId: 'folder:unfiled', title: '原始卡' });
  session.close();

  // 制造历史库配对令牌错配并保留活跃 -wal
  const histPath = path.join(dir, 'history.sqlite');
  const histDb = new DatabaseSync(histPath);
  histDb.exec("UPDATE history_generation SET token=X'00112233445566778899AABBCCDDEEFF' WHERE id=1;");
  histDb.close();

  const libPath = path.join(dir, 'library.sqlite');
  const beforeLib = sha256(libPath);
  const beforeHist = sha256(histPath);

  assert.equal(inconsistentHistory(dir), true);
  assert.throws(() => RustStorageSession.open(dir, false), /不匹配/);

  assert.equal(sha256(libPath), beforeLib, '主库文件必须零字节改动');
  assert.equal(sha256(histPath), beforeHist, '历史库文件必须零字节改动');
});

test('Stage 2b: bundled RustSqliteConnection executes transactions, queries, and parameters cleanly', t => {
  const dir = makeTempDir('kn-rs-raw-sql-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const dbPath = path.join(dir, 'raw.sqlite');
  const conn = new RustSqliteConnection(dbPath, false);
  try {
    conn.exec('CREATE TABLE kv(k TEXT PRIMARY KEY, v INTEGER, note TEXT);');
    assert.equal(conn.inTransaction, false);
    conn.exec('BEGIN IMMEDIATE');
    assert.equal(conn.inTransaction, true);
    const r = conn.run('INSERT INTO kv(k,v,note) VALUES(?,?,?)', 'a', 42, 'hello');
    assert.equal(r.changes, 1);
    conn.exec('COMMIT');
    assert.equal(conn.inTransaction, false);
    const row = conn.get('SELECT k, v, note FROM kv WHERE k=?', 'a');
    assert.deepEqual(row, { k: 'a', v: 42, note: 'hello' });
    assert.equal(conn.all('SELECT * FROM kv').length, 1);
  } finally {
    conn.close();
  }
  assert.ok(getRustCore().coreVersion().length > 0);
});
