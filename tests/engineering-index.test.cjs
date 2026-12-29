// 工程索引在独立临时目录验证；不碰开发中的双仓缓存。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { tmpdir } = require('node:os');
const { join, dirname } = require('node:path');

function fixture(t) {
  const parent = fs.mkdtempSync(join(tmpdir(), 'kn-map-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, 'pc');
  function write(path, text) {
    const file = join(root, path);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  for (let n = 1; n <= 9; n++) write(`md/对齐/0${n}-规则.md`, '');
  write('src/core/a.ts', "// 示例职责\nexport { alpha } from './b';");
  write('tests/a.test.cjs', "test('测试归零', () => {});\n/ok/.test('ok');\ntest(`参数${n}`, fn);");
  return { root, write };
}

test('统一索引：缺安卓仓、缓存命中、新增及删除依赖、损坏恢复', async t => {
  const { refresh, lookup } = await import('../scripts/engineering-index.mjs');
  const { root, write } = fixture(t);
  const first = refresh(root);
  assert.equal(first.android, false);
  assert.equal(first.parsed, 2);
  assert.equal(refresh(root).parsed, 0);
  assert.equal(lookup(first).declarations, 2);
  assert.deepEqual(lookup(first, '测试归零', true).files[0].tests, [{ name:'测试归零', line:1 }]);
  write('src/core/b.ts', '// 依赖\nexport function alpha() {}');
  const next = refresh(root);
  assert.equal(next.parsed, 1);
  const result = lookup(next, 'alpha');
  assert.deepEqual(result.files.find(f => f.path.endsWith('/b.ts')).referencedBy, ['src/core/a.ts']);
  assert.deepEqual(result.files.find(f => f.path.endsWith('/a.ts')).exports, ['alpha']);
  write('src/core/b.ts', '// changed\nexport function beta() {}');
  assert.equal(refresh(root).parsed, 1);
  fs.unlinkSync(join(root, 'src/core/b.ts'));
  assert.deepEqual(lookup(refresh(root), 'src/core/a.ts').files[0].imports, []);
  write('scripts/.cache/code-map.json', '{');
  assert.equal(refresh(root).parsed, 2);
  assert.equal(refresh(root, true).parsed, 2);
});

test('统一索引：定位引擎、Kotlin 桥、Rust 分发、实现及回归行号', async t => {
  const { refresh, lookup } = await import('../scripts/engineering-index.mjs');
  const { root, write } = fixture(t);
  const rs = 'core-rs/crates/kn-storage-v48/src/';
  write(rs+'mobile.rs', '#[path = "mobile_training.rs"]\nmod training;\n"mobileTrainingCursor" => training::cursor(db, args),');
  write(rs+'mobile_training.rs', '// 分页\npub(super) fn cursor() {}\n#[test]\nfn paging() {}');
  write('../kndroid/app/src/main/java/com/incremental/reading/RustLibraryBridge.kt', '@JavascriptInterface fun rustTrainingCursor(json: String) = write("mobileTrainingCursor", json)');
  write('../kndroid/tools/mobile/engine/offline-engine-entry.ts', '\nnative.rustTrainingCursor(args);');
  const result = lookup(refresh(root), 'mobileTrainingCursor');
  const op = result.topics[0].bridges[0];
  assert.equal(result.android, true);
  assert.equal(op.engine[0].line, 2);
  assert.equal(op.kotlin[0].line, 1);
  assert.equal(op.dispatch.line, 3);
  assert.equal(op.implementation, rs+'mobile_training.rs');
  assert.equal(op.definition, 2);
  assert.equal(lookup(refresh(root), 'paging', true).files[0].tests[0].line, 4);
});

test('静态工程地图 JSON：提供目录职责、业务分组与查询命令，替代冗余地图 MD', async () => {
  const { MAP_FILE, readMap, routes } = await import('../scripts/business-map.mjs');
  const map = readMap();
  assert.equal(map.version, 1);
  assert.equal(map.cache, 'scripts/.cache/code-map.json');
  assert.ok(Object.keys(map.areas).length >= 12);
  assert.ok(Array.isArray(map.topics) && map.topics.length >= 18);
  assert.ok(fs.existsSync(MAP_FILE));
  assert.equal(fs.existsSync('md/项目原则/代码与架构原则/代码地图.md'), false);
  assert.equal(fs.existsSync('md/项目原则/代码与架构原则/测试清单.md'), false);
  const loaded = routes(process.cwd());
  assert.equal(loaded.length, map.topics.length);
  assert.ok(loaded.some(t => t.rust.includes('core-rs/crates/kn-storage-v48/src/mobile_training.rs')));
});

test('静态文档索引 JSON：合并快速入口与文档总索引，并关联工程地图', () => {
  const docIndex = JSON.parse(fs.readFileSync('md/文档索引.json', 'utf8'));
  assert.equal(docIndex.version, 1);
  assert.equal(docIndex.engineeringMap, 'md/项目原则/代码与架构原则/工程地图.json');
  assert.ok(Array.isArray(docIndex.align.chapters) && docIndex.align.chapters.length >= 11);
  assert.equal(fs.existsSync('md/快速入口.md'), false);
  assert.equal(fs.existsSync('md/文档总索引.md'), false);
  assert.equal(fs.existsSync('md/README.md'), false);
});
