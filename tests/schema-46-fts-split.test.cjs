const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { Repository, writeSnapshot, validateSnapshot, restoreSnapshot } = require('../dist/storage-test.cjs');

const repo = () => new Repository(fs.mkdtempSync(join(os.tmpdir(), 'fts-split-')));

test('schema 46 将 nodes_substrings 迁入独立 fts.sqlite，热库不残留 FTS 表与触发器', () => {
  const db = repo();
  try {
    assert.equal(db.info().schemaVersion, 46);
    assert.ok(fs.existsSync(join(db.dataDir, 'fts.sqlite')), '同目录生成 fts.sqlite');
    assert.ok(
      db.query("SELECT 1 FROM fts.sqlite_master WHERE type='table' AND name='nodes_substrings'").get(),
      'fts 库包含 nodes_substrings',
    );
    assert.equal(
      db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='nodes_substrings'").get(),
      undefined,
      '热库不再保留 nodes_substrings',
    );
    assert.equal(
      db.query("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'nodes_substrings_%'").get()
        .n,
      0,
      '热库不再挂载 FTS 触发器',
    );
  } finally {
    db.close();
  }
});

test('增改、改名、彻底删除均通过显式同步保持 fts.sqlite 检索准确', () => {
  const db = repo();
  try {
    const folder = db.create({ kind: 'folder', title: '分库目录' }).node;
    const card = db.create({ parentId: folder.id, kind: 'topic', title: '初始标题甲' }).node;
    db.save({ id: card.id, revision: 0, content: '正文关键词：量子隧穿效应', answer: '' });
    assert.deepEqual(
      db.search('量子隧穿').map(n => n.id),
      [card.id],
    );

    db.rename(card.id, '更名标题乙');
    assert.deepEqual(
      db.search('更名标题乙').map(n => n.id),
      [card.id],
    );
    assert.deepEqual(db.search('初始标题甲'), [], '旧标题应从 FTS 移除');

    db.save({ id: card.id, revision: 1, content: '正文已改为超导迈斯纳效应', answer: '' });
    assert.deepEqual(
      db.search('迈斯纳效应').map(n => n.id),
      [card.id],
    );
    assert.deepEqual(db.search('量子隧穿'), [], '旧正文应从 FTS 移除');

    db.remove(card.id);
    db.trashPurge(card.id);
    assert.deepEqual(db.search('迈斯纳效应'), [], '彻底删除后 FTS 同步清除');
    assert.equal(
      db.query('SELECT COUNT(*) AS n FROM fts.nodes_substrings WHERE nodes_substrings MATCH ?').get('"迈斯纳效应"').n,
      0,
    );
  } finally {
    db.close();
  }
});

test('快照免打包 fts.sqlite，恢复快照并重开后自动重建全文索引', async () => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'fts-snap-root-'));
  const dir = join(root, 'library');
  fs.mkdirSync(dir);
  const out = fs.mkdtempSync(join(os.tmpdir(), 'fts-snap-out-'));
  let db = new Repository(dir);
  try {
    const folder = db.create({ kind: 'folder', title: '快照目录' }).node;
    const card = db.create({ parentId: folder.id, kind: 'topic', title: '快照索引卡' }).node;
    db.save({ id: card.id, revision: 0, content: '唯一检索短语：星际尘埃云光谱', answer: '' });

    const snap = await writeSnapshot(dir, out);
    assert.ok(!fs.existsSync(join(snap, 'library', 'fts.sqlite')), '快照不打包 fts.sqlite');
    await validateSnapshot(snap);

    await restoreSnapshot(snap, dir, async () => {
      db.close();
    });
    assert.ok(!fs.existsSync(join(dir, 'fts.sqlite')), '恢复后的目录初始无 fts.sqlite');

    db = new Repository(dir);
    assert.ok(fs.existsSync(join(dir, 'fts.sqlite')), '重开后自动生成 fts.sqlite');
    assert.deepEqual(
      db.search('星际尘埃云').map(n => n.id),
      [card.id],
      '重开后全文索引自动恢复可检索',
    );
  } finally {
    db.close();
    fs.rmSync(out, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('flushFtsDirty 支持分批微批刷入，逐批耗尽 fts_unindexed', () => {
  const db = repo();
  try {
    const folder = db.create({ kind: 'folder', title: '微批目录' }).node;
    const ids = [];
    for (let i = 0; i < 5; i++) {
      const c = db.create({ parentId: folder.id, kind: 'topic', title: '微批卡' + i }).node;
      db.save({ id: c.id, revision: 0, content: '微批内容标志_' + i, answer: '' });
      ids.push(c.id);
    }
    // 模拟延迟队列待重建场景
    db.db.exec('DELETE FROM fts.nodes_substrings;');
    for (const id of ids) db.query('INSERT OR IGNORE INTO fts_unindexed(node_id) VALUES(?)').run(id);
    assert.equal(db.flushFtsDirty(2), 2);
    assert.equal(db.query('SELECT COUNT(*) AS n FROM fts_unindexed').get().n, 3);
    assert.equal(db.flushFtsDirty(2), 2);
    assert.equal(db.flushFtsDirty(2), 1);
    assert.equal(db.query('SELECT COUNT(*) AS n FROM fts_unindexed').get().n, 0);
    assert.equal(db.search('微批内容标志_4').length, 1);
  } finally {
    db.close();
  }
});

test('批量导入冷热分级：标题实时入 FTS，正文入延迟队列并在搜索前自动补齐', () => {
  const { importMarkdownToSystem } = require('../dist/storage-test.cjs');
  const db = repo();
  const srcDir = fs.mkdtempSync(join(os.tmpdir(), 'fts-tiered-md-'));
  try {
    db.ensureDefaultFolder();
    fs.writeFileSync(join(srcDir, '分级检索标题.md'), '# 分级检索标题\n\n冷热分级正文唯一词：拉格朗日乘子法', 'utf8');
    const report = importMarkdownToSystem(db, srcDir);
    assert.equal(report.cards, 1);
    assert.equal(db.query('SELECT COUNT(*) AS n FROM fts_unindexed').get().n, 1, '批量导入正文应先进入延迟队列');
    assert.equal(
      db.query('SELECT COUNT(*) AS n FROM fts.nodes_substrings WHERE nodes_substrings MATCH ?').get('"分级检索标题"').n,
      1,
      '标题无需刷盘即可立即命中 FTS',
    );
    assert.equal(
      db.query('SELECT COUNT(*) AS n FROM fts.nodes_substrings WHERE nodes_substrings MATCH ?').get('"拉格朗日乘子"').n,
      0,
      '刷盘前正文尚未写入 FTS',
    );
    assert.equal(db.search('拉格朗日乘子').length, 1, '调用 search 时自动刷盘确保正文检索强一致');
    assert.equal(db.query('SELECT COUNT(*) AS n FROM fts_unindexed').get().n, 0);
  } finally {
    db.close();
    fs.rmSync(srcDir, { recursive: true, force: true });
  }
});
