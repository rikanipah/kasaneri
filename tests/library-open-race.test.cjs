/** 两次文件检查间允许另一个连接完成冷启动，真正丢失的数据库仍需拒绝。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository } = require('../dist/storage-test.cjs');

function fixture(t) {
  const root = fs.mkdtempSync(join(tmpdir(), 'library-open-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return join(root, 'library');
}

for (const [method, step] of [['statSync', '首次查询文件大小'], ['existsSync', '首次检查历史库是否存在']]) {
  test(step + '后另一连接完成建库，当前连接读到同一份资料', t => {
    const dir = fixture(t);
    const history = join(dir, 'history.sqlite');
    const library = join(dir, 'library.sqlite');
    const read = fs[method];
    let initialized = false;
    t.mock.method(fs, method, (file, ...args) => {
      const result = read(file, ...args);
      if (!initialized && !result && (file === history || (method === 'statSync' && file === library))) {
        // 先保留真实的检查结果，在调用者继续执行前完成另一连接的建库和写入。
        initialized = true;
        const peer = new Repository(dir);
        try {
          peer.setSetting('fixture', 'peer');
        } finally {
          peer.close();
        }
      }
      return result;
    });
    const repo = new Repository(dir);
    try {
      assert.ok(initialized);
      assert.equal(repo.getSetting('fixture'), 'peer');
    } finally {
      repo.close();
    }
  });
}

for (const [name, missing, empty] of [
  ['缺主库', 'library.sqlite', false],
  ['主库为空', 'library.sqlite', true],
  ['缺历史库', 'history.sqlite', false],
]) {
  test(name + '时拒绝开库，不补建或改写剩余文件', t => {
    const dir = fixture(t);
    new Repository(dir).close();
    const file = join(dir, missing);
    const other = join(dir, missing === 'library.sqlite' ? 'history.sqlite' : 'library.sqlite');
    const before = fs.readFileSync(other);
    assert.ok(before.length);
    if (empty) fs.truncateSync(file, 0);
    else fs.unlinkSync(file);
    const error = missing === 'library.sqlite' ? /资料库完整性校验失败/ : /快照缺少历史日志库文件/;
    assert.throws(() => new Repository(dir).close(), error);
    assert.equal(fs.statSync(file, { throwIfNoEntry: false })?.size, empty ? 0 : undefined);
    assert.deepEqual(fs.readFileSync(other), before);
  });
}

test('主库版本先可见，等另一连接提交历史表后再校验', t => {
  const dir = fixture(t);
  const peer = new Repository(dir);
  try {
    // 暂存表名使其他连接看不到目标表，直到写入端提交。
    peer.db.exec('ALTER TABLE hist.anki_review_log RENAME TO pending_log');
    peer.db.exec('BEGIN IMMEDIATE; ALTER TABLE hist.pending_log RENAME TO anki_review_log');
    const { DatabaseSync } = require('node:sqlite');
    const exec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, 'exec', function (sql, ...args) {
      if (sql === 'BEGIN IMMEDIATE' && this !== peer.db && peer.db.isTransaction) peer.db.exec('COMMIT');
      return exec.call(this, sql, ...args);
    });
    const repo = new Repository(dir);
    try {
      assert.equal(peer.db.isTransaction, false);
      assert.equal(repo.query('SELECT COUNT(*) AS n FROM hist.anki_review_log').get().n, 0);
    } finally {
      repo.close();
    }
  } finally {
    peer.close();
  }
});

test('历史表真正缺失时拒绝开库，不擅自重建', t => {
  const dir = fixture(t);
  const peer = new Repository(dir);
  try {
    peer.db.exec('DROP TABLE hist.anki_review_log');
    assert.throws(() => new Repository(dir).close(), /资料库完整性校验失败/);
    assert.equal(peer.query("SELECT 1 FROM hist.sqlite_schema WHERE name='anki_review_log'").get(), undefined);
  } finally {
    peer.close();
  }
});
