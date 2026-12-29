const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [join(__dirname, '../src/sync/runtime/device-book.ts')],
  platform: 'node', bundle: true, format: 'cjs', write: false, loader: { '.md': 'text' },
});
const mod = {};
new Function('module', 'require', '__dirname', bundle.outputFiles[0].text)(mod, require, __dirname);
const { createDeviceBook } = mod.exports;

function peer(name, port) {
  const lastAddress = `127.0.0.1:${port}`;
  return { name, deviceId: randomUUID(), addresses: [lastAddress], lastAddress, paused: false, verifiedAt: 1 };
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kn-device-name-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const local = randomUUID();
  return () => createDeviceBook(dir, local);
}

test('paired names reserve unchanged devices first and survive reload without changing pins', t => {
  const open = fixture(t);
  const book = open();
  const first = peer('电脑', 41001);
  const second = peer('手机', 41002);
  const third = peer('手机', 41003);
  book.replace([first, second]);
  book.replace([...book.list(), third]);
  assert.equal(book.list()[2].name, '手机(2)');
  book.replace([{ ...first, name: '手机' }, ...book.list().slice(1)]);
  const saved = open();
  assert.deepEqual(saved.list(), [{ ...first, name: '手机(3)' }, second, { ...third, name: '手机(2)' }]);
  assert.equal(saved.pinnedId(first.lastAddress), first.deviceId);
  assert.throws(() => saved.replace([...saved.list(), { ...peer('手机', 41004), deviceId: second.deviceId }]));
  assert.throws(() => saved.replace([...saved.list(), peer('手机', 41002)]));
  saved.replace(saved.list().slice(0, 2));
  saved.replace([...saved.list(), third]);
  assert.equal(saved.list()[2].name, '手机(2)');
});

test('numbered and UTF-16 boundary names remain valid after pairing', t => {
  const open = fixture(t);
  const book = open();
  const stem = '字'.repeat(76);
  const full = stem + '𠮷ab';
  book.replace([peer('A(9)', 41001), peer('A(9)', 41002), peer(full, 41003), peer(full, 41004)]);
  assert.deepEqual(open().list().map(item => item.name), ['A(9)', 'A(10)', full, stem + '(2)']);
});
