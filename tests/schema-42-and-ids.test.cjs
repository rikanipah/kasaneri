const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { Repository } = require('../dist/storage-test.cjs');

const plan = (db, sql, ...args) => db.query('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => String(row.detail)).join(' | ');

test('schema 42 覆盖索引从 41 升级创建并命中锚点与标签查询计划', () => {
  const root = mkdtempSync(join(os.tmpdir(), 'schema42-'));
  const dir = join(root, 'library');
  try {
    const first = new Repository(dir);
    first.db.exec('DROP INDEX IF EXISTS idx_nodes_source_anchor_cover; DROP INDEX IF EXISTS idx_node_tags_tag_node; PRAGMA user_version=41;');
    first.close();

    const db = new Repository(dir);
    try {
      assert.equal(Number(db.query('PRAGMA user_version').get().user_version), 47);
      const indexes = db.query("SELECT name FROM sqlite_master WHERE type='index'").all().map(row => String(row.name));
      assert.ok(indexes.includes('idx_nodes_source_anchor_cover'), '缺 idx_nodes_source_anchor_cover');
      assert.ok(indexes.includes('idx_node_tags_tag_node'), '缺 idx_node_tags_tag_node');

      const anchorPlan = plan(db, "SELECT id,anchor,kind FROM nodes WHERE source_id=? AND kind IN ('material','cloze','topic') AND anchor IS NOT NULL AND deleted_at IS NULL", 'src-1');
      assert.match(anchorPlan, /idx_nodes_source_anchor_cover/, `锚点查询未命中覆盖索引：${anchorPlan}`);

      const tagPlan = plan(db, "SELECT node_id FROM node_tags WHERE tag='buried'");
      assert.match(tagPlan, /idx_node_tags_tag_node/, `标签查询未命中覆盖索引：${tagPlan}`);
    } finally {
      db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('节点 ID 在同毫秒与时钟回拨时严格保持单调递增', () => {
  const root = mkdtempSync(join(os.tmpdir(), 'node-id-mono-'));
  const db = new Repository(join(root, 'library'));
  const originalNow = Date.now;
  try {
    const folder = db.create({ kind: 'folder', title: '测试目录' }).node;
    const base = originalNow() + 10_000;
    let fakeNow = base;
    Date.now = () => fakeNow;
    const ids = [];
    for (let i = 0; i < 20; i++) {
      if (i === 10) fakeNow = base - 500; // 模拟系统时钟回拨
      ids.push(db.create({ kind: 'topic', parentId: folder.id, title: '卡_' + i }).node.id);
      assert.match(ids[i], /^0000-[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    for (let i = 1; i < ids.length; i++) {
      assert.ok(ids[i] > ids[i - 1], `第 ${i} 个 ID 未严格递增: ${ids[i - 1]} -> ${ids[i]}`);
    }
  } finally {
    Date.now = originalNow;
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});
