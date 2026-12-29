const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository } = require('../dist/storage-test.cjs');

const DAY = 86400000;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'todo-load-buckets-'));
  const db = new Repository(join(root, 'library'));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const folder = db.create({ kind: 'folder', title: '待办' }).node.id;
  const add = (title, due, { enabled = 1, eligible = 1 } = {}) => {
    const node = db.create({ kind: 'topic', parentId: folder, title, content: '正文' }).node;
    db.query('INSERT OR REPLACE INTO reading_state(node_id,due_at,enabled) VALUES(?,?,?)').run(node.id, due, enabled);
    if (eligible !== 1) db.query('UPDATE reading_state SET eligible=? WHERE node_id=?').run(eligible, node.id);
    return node.id;
  };
  return { db, add };
}

test('readingLoads 按相对 start 的 86400000ms 学习日聚合并保留范围与过滤', t => {
  const { db, add } = fixture(t);
  const start = Date.UTC(2026, 0, 10, 4, 0, 0);
  const end = start + 3 * DAY;
  const self = add('本卡', start + 123);
  add('起点桶-起点', start);
  add('起点桶-日内', start + 1);
  add('起点桶-日末', start + DAY - 1);
  add('次日桶-起点', start + DAY);
  add('次日桶-日内', start + DAY + 12345);
  add('第三桶-起点', start + 2 * DAY + 500);
  add('第三桶-末端前', end - 1);
  add('范围外-起点前', start - 1);
  add('范围外-终点', end);
  add('范围外-终点后', end + DAY);
  add('已禁用', start + 10, { enabled: 0 });
  add('无资格', start + 20, { eligible: 0 });

  assert.deepEqual(Array.from(db.reading.readingLoads(self, start, end), row => ({ ...row })), [
    { due: start, count: 3 },
    { due: start + DAY, count: 2 },
    { due: start + 2 * DAY, count: 2 },
  ]);
});

test('readingLoads 桶起点相对任意 start 偏移，不按 UTC 午夜取整', t => {
  const { db, add } = fixture(t);
  const start = Date.UTC(2026, 0, 10, 0, 0, 0) + 3 * 3600000 + 17;
  const end = start + 2 * DAY;
  const self = add('本卡', start + 50);
  add('第一桶', start + 100);
  add('第一桶尾', start + DAY - 1);
  add('第二桶', start + DAY);
  add('第二桶尾', end - 1);

  assert.deepEqual(Array.from(db.reading.readingLoads(self, start, end), row => ({ ...row })), [
    { due: start, count: 2 },
    { due: start + DAY, count: 2 },
  ]);
});
