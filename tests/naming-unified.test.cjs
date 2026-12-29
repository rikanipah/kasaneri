/** 回归测试：统一重名处理（md/对齐/00-总则与术语.md 第 0.1 节第 10 项）。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { buildSync } = require('esbuild');
const {
  EditorState,
  Repository,
  addReadingPoint,
  history,
  listReadingPoints,
  readingPointExtension,
  renameReadingPoint,
} = require('../dist/storage-test.cjs');

function bundleExports(source) {
  const code = buildSync({
    stdin: { contents: source, resolveDir: resolve(__dirname, '../src'), loader: 'ts' },
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    bundle: true,
    write: false,
  }).outputFiles[0].text;
  const mod = { exports: {} };
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  return mod.exports;
}

const { nextUniqueName, dedupeLibraryLabel } = bundleExports(`
  export { nextUniqueName } from './core/card';
  export { dedupeLibraryLabel } from './app/libraries';
`);

function repo(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kn-unique-name-'));
  const db = new Repository(dir);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return db;
}

test('nextUniqueName：未重名保留原名，重名从 (2) 起，已有数字后缀从下一号续号', () => {
  assert.equal(nextUniqueName('  数学  ', ['语文']), '数学');
  assert.equal(nextUniqueName('数学', []), '数学');
  assert.equal(nextUniqueName('数学', ['数学']), '数学(2)');
  assert.equal(nextUniqueName('数学', ['数学', '数学(2)']), '数学(3)');
  assert.equal(nextUniqueName('数学', ['数学', '数学(3)']), '数学(2)');
  assert.equal(nextUniqueName('数学(2)', ['数学(2)']), '数学(3)');
  assert.equal(nextUniqueName('数学(2)', ['数学', '数学(2)', '数学(3)']), '数学(4)');
  assert.equal(nextUniqueName('数学(1)', ['数学(1)']), '数学(2)');
  assert.equal(nextUniqueName('数学(0)', ['数学(0)']), '数学(2)');
  assert.equal(nextUniqueName('(2)', ['(2)']), '(3)');
});

test('资料库重名：先占者保留原名，后操作者从 (2) 起顺延且支持续号', () => {
  const registry = {
    schemaVersion: 2,
    activeId: 'lib-1',
    libraries: [{ id: 'lib-1', sharedId: 's1', name: '数学', createdAt: '2026-01-01T00:00:00.000Z' }],
  };
  assert.equal(dedupeLibraryLabel(registry, '数学'), '数学(2)');
  registry.libraries.push({ id: 'lib-2', sharedId: 's2', name: '数学(2)', createdAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(dedupeLibraryLabel(registry, '数学'), '数学(3)');
  assert.equal(dedupeLibraryLabel(registry, '数学(2)'), '数学(3)');
  assert.equal(dedupeLibraryLabel(registry, '数学(2)', 'lib-2'), '数学(2)');
  assert.equal(dedupeLibraryLabel(registry, '  新库  '), '新库');
  // 大小写冲突仍按既有语义视为同名
  const latin = {
    schemaVersion: 2,
    activeId: 'lib-a',
    libraries: [{ id: 'lib-a', sharedId: 's1', name: 'Notes', createdAt: '2026-01-01T00:00:00.000Z' }],
  };
  assert.equal(dedupeLibraryLabel(latin, 'notes'), 'notes(2)');
});

test('文件夹新建与改名：同一父级内按 (2) 起顺延，异父级允许同名，删除后空号可复用', t => {
  const db = repo(t);
  const first = db.create({ kind: 'folder', title: '牌组' }).node;
  const second = db.create({ kind: 'folder', title: '牌组' }).node;
  const third = db.create({ kind: 'folder', title: '牌组' }).node;
  assert.deepEqual([first.title, second.title, third.title], ['牌组', '牌组(2)', '牌组(3)']);

  // 异父级各自独立比较
  const childA = db.create({ kind: 'folder', title: '牌组', parentId: first.id }).node;
  const childB = db.create({ kind: 'folder', title: '牌组', parentId: second.id }).node;
  assert.equal(childA.title, '牌组');
  assert.equal(childB.title, '牌组');

  // 同一父级下再建重名：已有 (2)(3) 后取 (4)
  const fourth = db.create({ kind: 'folder', title: '牌组(2)' }).node;
  assert.equal(fourth.title, '牌组(4)');

  // 改为自身原名保持不变；改名遇到同级同名顺延
  db.rename(third.id, '牌组(3)');
  assert.equal(db.getNode(third.id).title, '牌组(3)');
  const other = db.create({ kind: 'folder', title: '其他' }).node;
  db.rename(other.id, '牌组');
  assert.equal(db.getNode(other.id).title, '牌组(5)');
  db.rename(childA.id, '牌组');
  assert.equal(db.getNode(childA.id).title, '牌组', '异父级改名不与其他父级比较');

  // 删除后的空号可复用
  db.remove(second.id);
  const reused = db.create({ kind: 'folder', title: '牌组' }).node;
  assert.equal(reused.title, '牌组(2)');
});

test('普通卡片继续允许完全同名，不受文件夹判重影响', t => {
  const db = repo(t);
  const folder = db.create({ kind: 'folder', title: '文件夹' }).node;
  const a = db.create({ kind: 'topic', title: '同名卡', parentId: folder.id }).node;
  const b = db.create({ kind: 'topic', title: '同名卡', parentId: folder.id }).node;
  const c = db.create({ kind: 'material', title: '同名卡', parentId: a.id }).node;
  const d = db.create({ kind: 'cloze', title: '同名卡', parentId: folder.id }).node;
  assert.deepEqual([a.title, b.title, c.title, d.title], ['同名卡', '同名卡', '同名卡', '同名卡']);
});

function readingHarness(doc) {
  let state = EditorState.create({
    doc,
    extensions: [history(), readingPointExtension({ points: [], visible: true, flashingId: null })],
  });
  return {
    get state() {
      return state;
    },
    dispatch(...specs) {
      const tr = specs.length === 1 && specs[0] && specs[0].startState ? specs[0] : state.update(...specs);
      state = tr.state;
      return tr;
    },
  };
}

test('阅读点：同一张卡内新增与重命名按 (2) 起顺延，已有 (2) 后缀续号，改名自身不变', () => {
  const editor = readingHarness(['第一段内容', '第二段内容', '第三段内容'].join('\n'));
  const line1 = editor.state.doc.line(1);
  const line2 = editor.state.doc.line(2);
  const line3 = editor.state.doc.line(3);

  const p1 = addReadingPoint(editor, { id: 'rp-1', name: '重点', from: line1.from, to: line1.to });
  const p2 = addReadingPoint(editor, { id: 'rp-2', name: '重点', from: line2.from, to: line2.to });
  assert.equal(p1.name, '重点');
  assert.equal(p2.name, '重点(2)');

  // 以已有 (2) 名称新增 -> 从下一号继续
  const p3 = addReadingPoint(editor, { id: 'rp-3', name: '重点(2)', from: line3.from, to: line3.to });
  assert.equal(p3.name, '重点(3)');

  // 重命名为同级已有名称 -> 从下一号续号；重命名为自身原名不变
  assert.equal(renameReadingPoint(editor, 'rp-1', '重点(2)'), true);
  assert.equal(listReadingPoints(editor.state).find(point => point.id === 'rp-1').name, '重点(4)');
  assert.equal(renameReadingPoint(editor, 'rp-2', '重点(2)'), true);
  assert.equal(listReadingPoints(editor.state).find(point => point.id === 'rp-2').name, '重点(2)');

  // 默认段落名重复也顺延
  const editor2 = readingHarness(['同一段默认名称', '另一段'].join('\n'));
  const firstLine = editor2.state.doc.line(1);
  const secondLine = editor2.state.doc.line(2);
  const d1 = addReadingPoint(editor2, { id: 'rp-d1', from: firstLine.from, to: firstLine.to });
  const d2 = addReadingPoint(editor2, { id: 'rp-d2', name: '同一段默认名称', from: secondLine.from, to: secondLine.to });
  assert.equal(d1.name, '同一段默认名称');
  assert.equal(d2.name, '同一段默认名称(2)');
});
