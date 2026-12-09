// 预编译语句缓存：既要「动态 SQL 不再无限堆积」，也要「淘汰后还能透明重建」。
// 旧版 SqlCore.statements 没有上限，实测 3,400 次查询留下 3,800 个 StatementSync、RSS 涨 117 MB。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync } = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const { Repository, CardCatalog, collectSyncOps } = require('../dist/storage-test.cjs');

function library() {
  return join(mkdtempSync(join(os.tmpdir(), 'stmt-cache-')), 'library');
}
const cached = db => db.sql.statements.size;

test('预编译语句缓存有 128 上限，淘汰最老的一条后再次调用能透明重建', () => {
  const db = new Repository(library());
  try {
    for (let index = 0; index < 500; index++) db.query(`SELECT ${index} AS value`).get();
    assert.ok(cached(db) <= 128, `缓存 ${cached(db)} 条，超过 128 上限`);
    // 早期被淘汰的那条语句应当能重新 prepare 并返回正确结果
    assert.equal(Number(db.query('SELECT 7 AS value').get().value), 7);
    assert.equal(Number(db.query('SELECT 499 AS value').get().value), 499);
    assert.ok(cached(db) <= 128, '重新 prepare 之后仍不能超上限');
  } finally {
    db.close();
  }
});

test('is:due / is:buried 改成参数绑定：500 个不同时间点只涨 ≤5 条语句', () => {
  const db = new Repository(library());
  try {
    const folder = db.create({ kind: 'folder', title: '牌组' }).node;
    for (let index = 0; index < 3; index++) db.create({ kind: 'cloze', parentId: folder.id, title: '卡' + index, content: '问', answer: '答' });
    let clock = 1700000000000;
    const catalog = new CardCatalog(db, () => clock);
    const before = cached(db);
    for (let index = 0; index < 500; index++) {
      clock += 1000;
      catalog.list({ query: 'is:due' });
      catalog.list({ query: 'is:buried' });
    }
    const grown = cached(db) - before;
    assert.ok(grown <= 5, `语句缓存涨了 ${grown} 条，说明时间戳还在拼 SQL`);
  } finally {
    db.close();
  }
});

test('collectSyncOps 变长批次改 json_each：1..200 不同长度不再各留一条语句', () => {
  const db = new Repository(library());
  try {
    const before = cached(db);
    for (let length = 1; length <= 200; length++) {
      collectSyncOps(db, Array.from({ length }, (_, index) => 'evt-' + index));
    }
    const grown = cached(db) - before;
    assert.ok(grown <= 5, `语句缓存涨了 ${grown} 条，说明还在按批长度拼 IN(?,?,…)`);
  } finally {
    db.close();
  }
});
