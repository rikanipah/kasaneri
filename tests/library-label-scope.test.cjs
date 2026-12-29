// 总则 0.1 第 10 项：只加载源码，测试数据仅存于内存和临时目录。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

function loadLibraryLabel() {
  const { outputFiles } = buildSync({
    stdin: {
      contents: "export { dedupeLibraryLabel } from './app/libraries';",
      resolveDir: join(__dirname, '../src'), loader: 'ts',
    },
    platform: 'node', format: 'cjs', external: ['electron'], bundle: true, write: false,
  });
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', outputFiles[0].text)(mod, mod.exports, require);
  return mod.exports.dedupeLibraryLabel;
}

const dedupeLibraryLabel = loadLibraryLabel();

test('库名、显示名、同级目录和文件按 Unicode 大小写连续避让，保留首个空号', t => {
  const parent = fs.mkdtempSync(join(tmpdir(), 'kn-label-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const folder = join(parent, 'ÉTUDE库(3)');
  fs.mkdirSync(folder);
  fs.writeFileSync(join(folder, 'Étude库(5)'), '子目录内容');
  fs.writeFileSync(join(parent, 'étUDe库(4)'), '同级文件');
  const snapshot = dir => fs.readdirSync(dir, { withFileTypes: true }).map(entry => {
    const path = join(dir, entry.name);
    return [entry.name, entry.isDirectory() ? snapshot(path) : fs.readFileSync(path)];
  });
  const before = snapshot(parent);
  const libraries = [
    { id: 'a', name: 'étuDE库', displayName: '其他名称' },
    { id: 'b', name: '其他库', displayName: 'ÉtuDE库(2)' },
    { id: 'c', name: 'Étude库(6)' },
  ];
  const registry = { libraries };
  const entries = [...libraries];
  const original = structuredClone(registry);
  assert.equal(dedupeLibraryLabel(registry, 'Étude库'), 'Étude库(3)');
  assert.equal(dedupeLibraryLabel(registry, '  Étude库  ', undefined, parent), 'Étude库(5)');
  assert.equal(dedupeLibraryLabel(registry, 'Étude库(3)', undefined, parent), 'Étude库(5)');
  assert.equal(dedupeLibraryLabel(registry, 'Étude库(3)', 'a', parent), 'Étude库(5)');
  assert.deepEqual(registry, original);
  assert.strictEqual(registry.libraries, libraries);
  entries.forEach((entry, i) => assert.strictEqual(libraries[i], entry));
  assert.deepEqual(snapshot(parent), before);
});

test('按 ID 同时排除自身库名和显示名，仍避让其他库的占用', () => {
  const self = { id: 'self', name: '資料Ω', displayName: '筆記Ω(7)' };
  const other = { id: 'other', name: '筆記ω(8)', displayName: '資料ω(2)' };
  const registry = { libraries: [self, other] };
  assert.equal(dedupeLibraryLabel(registry, '資料ω', self.id), '資料ω');
  assert.equal(dedupeLibraryLabel(registry, '筆記ω(7)', self.id), '筆記ω(7)');
  assert.equal(dedupeLibraryLabel(registry, '筆記Ω(7)'), '筆記Ω(9)');
  assert.equal(dedupeLibraryLabel(registry, '資料Ω(2)', self.id), '資料Ω(3)');
  assert.strictEqual(registry.libraries[0], self);
  assert.strictEqual(registry.libraries[1], other);
});
