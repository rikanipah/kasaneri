/** 通过切库 IPC 验证目标库打开失败及原库恢复失败时的处理。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { transformSync } = require('esbuild');

const source = readFileSync(join(__dirname, '../src/app/library-host/index.ts'), 'utf8');
const { code } = transformSync(source, { loader: 'ts', format: 'cjs', target: 'node24' });

function fixture(failures) {
  const calls = new Map();
  const finishes = [];
  const attempts = [];
  const logs = [];
  const registry = { activeId: 'a', libraries: [{ id: 'a' }, { id: 'b' }] };
  const modules = {
    'node:path': require('node:path'),
    'node:fs/promises': { mkdir: async () => {} },
    'node:worker_threads': { Worker: class {} },
    '../../core/i18n': { t: key => key, getLocale: () => 'zh' },
    '../database-client': { DatabaseClient: class { available = true; ready = Promise.resolve(); async close() {} } },
    '../libraries': {
      readLibraryRegistry: () => registry,
      checkedLibraryPaths: (_, __, id) => ({ libraryDir: id, trashDir: id + '-trash' }),
      setActiveLibrary: (_, id) => { registry.activeId = id; return registry; },
    },
    '../open-library-v48': {
      async prepareLibraryV48() {
        attempts.push(registry.activeId);
        if (failures.length) throw failures.shift();
      },
    },
    './workspaces': { createLibraryWindows: () => ({ any: () => false, settled: async () => {} }) },
    './sync-storage': { registerSyncStorage() {} },
    './read-only': { checkBeforeOpen: async dir => { assert.ok(['a','b'].includes(dir)); return true; } },
    './maintenance': { monitorMain: () => async () => {} },
    './transfer-ipc': { registerLibraryTransferIpc() {} },
    './inventory': { registerInventory() {} },
    './manager': { registerLibraryManager() {}, recoverLibraryMove() {} },
    './recovery': { registerRecovery() {} },
  };
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', code)(id => modules[id] ?? {}, mod, mod.exports);
  const host = mod.exports.createLibraryHost({
    defaultDataDir: 'a', stateDir: 'state', baseDir: 'app',
    writeLog: (label, error) => logs.push(error),
  });
  host.registerIpc({ handle: (name, fn) => calls.set(name, fn) }, {
    isOurWindow: () => true,
    prepareLibrarySwitch: async () => committed => finishes.push(committed),
  }, {});
  return { host, attempts, finishes, logs, change: (id = 'b') => calls.get('reading:libraries-switch')({}, id) };
}

test('切换失败恢复原库，原错误不变，再次切换成功', async () => {
  const target = new Error('target');
  const f = fixture([target]);
  await assert.rejects(f.change(), error => error === target);
  assert.equal(f.host.activeDatabase().available, true);
  assert.equal((await f.change()).activeId, 'b');
  assert.deepEqual(f.attempts, ['b', 'a', 'b']);
  assert.deepEqual(f.finishes, [false, true]);
});

test('切换和恢复均失败时保留两次错误，解除故障后仍可切换', async () => {
  const target = new Error('target');
  const original = new Error('original');
  const f = fixture([target, original]);
  await assert.rejects(f.change(), error => {
    assert.deepEqual(error.cause?.errors, [target, original]);
    assert.deepEqual(f.logs, [target, original]);
    return true;
  });
  assert.throws(() => f.host.activeDatabase());
  assert.deepEqual(f.finishes, [false]);
  assert.equal((await f.change('a')).activeId, 'a');
  assert.equal(f.host.activeDatabase().available, true);
  assert.deepEqual(f.attempts, ['b', 'a', 'a']);
  assert.deepEqual(f.finishes, [false, true]);
});
