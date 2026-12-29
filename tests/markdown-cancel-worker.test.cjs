// 依据 md/对齐/00-总则与术语.md 第 0.1 节第 9 项与 01-数据.md「取消 Anki 或 Markdown 导入」：
// 经隔离的 DatabaseClient 真实 Worker 验证 Markdown 导入取消不写库，同一资料库重试成功后取消状态置为 2。
// 仅使用临时资料库与 FSRS-6 基线，不触碰正式库。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { DatabaseClient, Repository } = require('../dist/storage-test.cjs');

const count = (db, table) => db.query(`SELECT count(*) AS n FROM ${table}`).get().n;
const snapshot = db => ({
  nodes: count(db, 'nodes'),
  system_cards: count(db, 'system_cards'),
  system_folders: count(db, 'system_folders'),
  external_links: count(db, 'external_links'),
  node_tags: count(db, 'node_tags'),
  reading_state: count(db, 'reading_state'),
  assets: count(db, 'assets'),
});

test('Markdown 导入取消不写库，同一资料库重试成功后取消槽为 2', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-markdown-cancel-'));
  const libraryDir = join(root, 'library');
  const trashDir = join(root, 'trash');
  const vault = join(root, 'vault');
  mkdirSync(join(vault, '子目录'), { recursive: true });
  writeFileSync(join(vault, '首篇.md'), '# 首篇\n\n正文');
  writeFileSync(join(vault, '子目录', '次篇.md'), '---\ntitle: 次篇\n---\n\n正文');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

  const client = new DatabaseClient(new Worker(join(__dirname, '../dist/worker.cjs'), {
    workerData: { libraryDir, trashDir, locale: 'zh-CN' },
  }), () => {});
  try {
    await client.ready;
    const read = () => {
      const db = new Repository(libraryDir, trashDir);
      try { return snapshot(db); } finally { db.close(); }
    };
    const before = read();

    const cancelBuffer = new SharedArrayBuffer(4);
    const cancelFlag = new Int32Array(cancelBuffer);
    cancelFlag[0] = 1;
    const cancelled = await client.request('importMarkdownToSystem', { sourcePath: vault, cancelBuffer });
    assert.deepEqual(cancelled, { cancelled: true });
    assert.equal(cancelFlag[0], 1);
    assert.deepEqual(read(), before, '取消后不得写入文件夹、卡片、附件或复习记录');

    const retryBuffer = new SharedArrayBuffer(4);
    const retryFlag = new Int32Array(retryBuffer);
    assert.equal(retryFlag[0], 0);
    const result = await client.request('importMarkdownToSystem', { sourcePath: vault, cancelBuffer: retryBuffer });
    assert.equal(result.cards, 2);
    assert.equal(result.folders, 2);
    assert.equal(result.skippedCards, 0);
    assert.match(result.sourceKey, /^md-system:/);
    assert.equal(retryFlag[0], 2, '提交阶段应把取消槽从 0 原子置为 2');
  } finally {
    await client.close();
  }

  const reopened = new Repository(libraryDir, trashDir);
  try {
    assert.equal(count(reopened, "nodes WHERE kind='material' AND deleted_at IS NULL"), 2);
    assert.equal(count(reopened, 'system_cards'), 2);
    assert.equal(count(reopened, "system_folders WHERE id LIKE 'system-folder:md:%'"), 2);
    assert.equal(count(reopened, "external_links WHERE system LIKE 'md-system:%'"), 2);
  } finally {
    reopened.close();
  }
});
