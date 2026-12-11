// schema 32：只加两条索引，不动任何列定义。
// study_node_operations 给「打开卡片信息」的单卡排程查询用；sync_content_dag 给内容 DAG 的拓扑读取用。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { Repository } = require('../dist/storage-test.cjs');

const plan = (db, sql, ...args) => db.query('EXPLAIN QUERY PLAN ' + sql).all(...args).map(row => String(row.detail)).join(' | ');

test('旧库从 schema 31 迁移：补两条索引，cardInfo 与内容拓扑都走新索引', () => {
  const dir = join(mkdtempSync(join(os.tmpdir(), 'schema32-')), 'library');
  const first = new Repository(dir);
  // 退回 31 版：删掉这两条索引并压低 user_version，模拟升级前的库
  first.db.exec('DROP INDEX IF EXISTS study_node_operations; DROP INDEX IF EXISTS sync_content_dag; PRAGMA user_version=31;');
  first.close();

  const db = new Repository(dir);
  try {
    assert.equal(Number(db.query('PRAGMA user_version').get().user_version), 46, '升级后应是 schema 46');
    const indexes = db
      .query("SELECT name FROM main.sqlite_schema WHERE type='index' UNION ALL SELECT name FROM hist.sqlite_schema WHERE type='index'")
      .all()
      .map(row => String(row.name));
    assert.ok(indexes.includes('study_node_operations'), '缺 study_node_operations');
    assert.ok(indexes.includes('sync_content_dag'), '缺 sync_content_dag');

    // cardInfo 的单卡排程查询：以前只命中 (session_id, reviewed_at)，等于扫全部 study_operations
    const cardInfo = plan(db, "SELECT * FROM study_operations WHERE node_id=? AND session_id=? AND kind='schedule'", 'card', 'session');
    assert.match(cardInfo, /study_node_operations/, `cardInfo 没走新索引：${cardInfo}`);

    // 内容 DAG 拓扑只读四列，应该完全走覆盖索引，不碰正文大字段
    const dag = plan(db, 'SELECT version_id,node_id,parents,created_at FROM sync_content_versions WHERE node_id=?', 'card');
    assert.match(dag, /sync_content_dag/, `拓扑查询没走覆盖索引：${dag}`);
  } finally {
    db.close();
  }
});

test('新库含两条 schema 32 索引', () => {
  const db = new Repository(join(mkdtempSync(join(os.tmpdir(), 'schema32-new-')), 'library'));
  try {
    assert.equal(Number(db.query('PRAGMA user_version').get().user_version), 46);
    const indexes = db
      .query("SELECT name FROM main.sqlite_schema WHERE type='index' UNION ALL SELECT name FROM hist.sqlite_schema WHERE type='index'")
      .all()
      .map(row => String(row.name));
    assert.ok(indexes.includes('study_node_operations'));
    assert.ok(indexes.includes('sync_content_dag'));
  } finally {
    db.close();
  }
});
