const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [join(__dirname, '../src/data/local-write-guard.ts')],
  platform: 'node',
  bundle: true,
  format: 'cjs',
  write: false,
});
const mod = {};
new Function('module', 'require', '__dirname', bundle.outputFiles[0].text)(mod, require, __dirname);
const { localWriteGuard } = mod.exports;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kn-local-write-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createLibrary(dir) {
  const db = new DatabaseSync(join(dir, 'library.sqlite'));
  db.exec(`
    CREATE TABLE archive_revision (id INTEGER PRIMARY KEY, revision TEXT, changed INTEGER);
    INSERT INTO archive_revision (id, revision, changed) VALUES (1, 'rev-1', 0);
    CREATE TABLE test_items (id INTEGER PRIMARY KEY, value TEXT);
  `);
  db.close();
}

test('初始未变化，跨连接提交写入后 changed 为 true', t => {
  const dir = fixture(t);
  createLibrary(dir);

  const guard = localWriteGuard(dir);
  try {
    assert.equal(guard.changed(), false);
    assert.equal(guard.changed(), false);

    const writer = new DatabaseSync(join(dir, 'library.sqlite'));
    try {
      writer.exec("INSERT INTO test_items (id, value) VALUES (1, 'hello')");
    } finally {
      writer.close();
    }

    assert.equal(guard.changed(), true);
  } finally {
    guard.close();
  }
});

test('archive_revision 修订变化也能被观察到', t => {
  const dir = fixture(t);
  createLibrary(dir);

  const guard = localWriteGuard(dir);
  try {
    assert.equal(guard.changed(), false);

    const writer = new DatabaseSync(join(dir, 'library.sqlite'));
    try {
      writer.exec("UPDATE archive_revision SET revision = 'rev-2', changed = 1 WHERE id = 1");
    } finally {
      writer.close();
    }

    assert.equal(guard.changed(), true);
  } finally {
    guard.close();
  }
});

test('只读打开不写入时 changed 仍为 false', t => {
  const dir = fixture(t);
  createLibrary(dir);

  const guard = localWriteGuard(dir);
  try {
    assert.equal(guard.changed(), false);

    const reader = new DatabaseSync(join(dir, 'library.sqlite'), { readOnly: true });
    try {
      const row = reader.prepare('SELECT revision FROM archive_revision WHERE id = 1').get();
      assert.equal(row.revision, 'rev-1');
      assert.equal(reader.prepare('SELECT COUNT(*) AS n FROM test_items').get().n, 0);
    } finally {
      reader.close();
    }

    assert.equal(guard.changed(), false);
  } finally {
    guard.close();
  }
});
