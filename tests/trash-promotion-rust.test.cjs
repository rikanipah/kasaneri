// 回收站子级提升目标由共享 Rust 单批判定的契约测试（仅限 FSRS-6 项目口径）。
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { test } = require('node:test');

const core = require(
  process.env.KASANERI_CORE_PATH
    ? resolve(process.env.KASANERI_CORE_PATH)
    : join(__dirname, '../native', `kasaneri-core.${process.platform}-${process.arch}.node`),
);

const plan = args => JSON.parse(core.domainCallJson('planTrashPromotion', JSON.stringify(args)));
const child = (id, kind, title, position, parentId = 'a') => ({ id, kind, title, position, parentId });

test('轻量提升目标：按 position,id 排序并给出容器/卡片目标与名称撤销', () => {
  const out = plan({
    targetsOnly: true,
    id: 'a',
    parentId: 'f',
    children: [
      child('c2', 'topic', 'C2', 2),
      child('f1', 'folder', '组', 1),
      child('c1', 'cloze', 'C1', 0),
    ],
    siblingTitles: ['组'],
    defaultFolderReady: true,
    maxChildren: 512,
  });
  assert.equal(out.fallback, null);
  assert.equal(out.ensureDefaultFolder, false);
  assert.deepEqual(out.ids, ['c1', 'f1', 'c2']);
  assert.deepEqual(out.destinations, [
    ['c1', 'f'],
    ['f1', 'f'],
    ['c2', 'f'],
  ]);
  assert.deepEqual(out.renames, [{ id: 'f1', rename: { beforeTitle: '组', afterTitle: '组(2)' } }]);
  assert.deepEqual(out.names, [['f1', { beforeTitle: '组', afterTitle: '组(2)' }]]);
});

test('轻量提升目标：原父级为空时卡片回落默认文件夹，文件夹目标保持为空', () => {
  const out = plan({
    targetsOnly: true,
    id: 'a',
    parentId: null,
    children: [child('c1', 'topic', 'C1', 0), child('f1', 'folder', 'F1', 1)],
    siblingTitles: [],
    defaultFolderReady: false,
  });
  assert.equal(out.fallback, 'folder:unfiled');
  assert.equal(out.ensureDefaultFolder, true);
  assert.deepEqual(out.destinations, [
    ['c1', 'folder:unfiled'],
    ['f1', null],
  ]);
  assert.deepEqual(out.renames, []);
  assert.deepEqual(out.names, []);

  const ready = plan({
    targetsOnly: true,
    id: 'a',
    parentId: null,
    children: [child('c1', 'topic', 'C1', 0)],
    siblingTitles: [],
    defaultFolderReady: true,
  });
  assert.equal(ready.fallback, 'folder:unfiled');
  assert.equal(ready.ensureDefaultFolder, false);
});

test('轻量提升目标：全为文件夹且原父级为空时不回落默认文件夹', () => {
  const out = plan({
    targetsOnly: true,
    id: 'a',
    parentId: null,
    children: [child('f1', 'folder', 'F1', 0), child('f2', 'folder', 'F2', 1)],
    siblingTitles: [],
    defaultFolderReady: false,
  });
  assert.equal(out.fallback, null);
  assert.equal(out.ensureDefaultFolder, false);
  assert.deepEqual(out.destinations, [
    ['f1', null],
    ['f2', null],
  ]);
});

test('轻量提升目标：同批文件夹顺延改名并累计占用，避免互相撞名', () => {
  const out = plan({
    targetsOnly: true,
    id: 'a',
    parentId: 'f',
    children: [child('f1', 'folder', '组', 0), child('f2', 'folder', '组', 1)],
    siblingTitles: ['组'],
    defaultFolderReady: true,
  });
  assert.deepEqual(out.destinations, [
    ['f1', 'f'],
    ['f2', 'f'],
  ]);
  assert.deepEqual(out.renames, [
    { id: 'f1', rename: { beforeTitle: '组', afterTitle: '组(2)' } },
    { id: 'f2', rename: { beforeTitle: '组', afterTitle: '组(3)' } },
  ]);
  assert.deepEqual(out.names, [
    ['f1', { beforeTitle: '组', afterTitle: '组(2)' }],
    ['f2', { beforeTitle: '组', afterTitle: '组(3)' }],
  ]);
});

test('轻量提升目标：单批超过上限时拒绝', () => {
  const children = Array.from({ length: 4 }, (_, index) =>
    child(`c${index}`, 'topic', `C${index}`, index),
  );
  assert.throws(() => plan({ targetsOnly: true, id: 'a', parentId: 'f', children, maxChildren: 3 }));
  assert.equal(plan({ targetsOnly: true, id: 'a', parentId: 'f', children, maxChildren: 4 }).ids.length, 4);
});

test('超过一页的提升保序，最后一页出现卡片才需要默认文件夹', () => {
  const source = readFileSync(join(__dirname, '../src/data/repositories/trash-promotion.ts'), 'utf8');
  const { code } = require('esbuild').transformSync(source, { loader: 'ts', format: 'cjs' });
  const mod = { exports: {} };
  const pages = [];
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => ({
    callRustDomain(op, args) {
      assert.equal(op, 'planTrashPromotion');
      pages.push(args.children.length);
      return plan(args);
    },
  }));
  const children = Array.from({ length: 513 }, (_, i) => child(`c${i}`, i === 512 ? 'topic' : 'folder', `F${i}`, i));
  const repo = { query: () => ({ all: (id, limit, offset) => children.slice(offset, offset + limit) }) };
  const result = mod.exports.planPromotionTargets(repo, 'a', null);
  assert.deepEqual(pages, [512, 1]);
  assert.deepEqual(result.ids, children.map(row => row.id));
  assert.equal(result.fallback, 'folder:unfiled');
  assert.deepEqual(result.destinations.at(-1), ['c512', 'folder:unfiled']);
});

test('桌面提升入口走 Rust 轻量模式且读取有界，不传全库节点', () => {
  const source = readFileSync(join(__dirname, '../src/data/repositories/trash-promotion.ts'), 'utf8');
  assert.match(source, /callRustDomain<PromotionTargetsPlan>\('planTrashPromotion'/);
  assert.match(source, /targetsOnly:\s*true/);
  assert.match(source, /maxChildren:\s*PROMOTION_BATCH_LIMIT/);
  assert.match(source, /WHERE parent_id=\? AND deleted_at IS NULL ORDER BY position,id LIMIT \?/);
  assert.doesNotMatch(source, /\bnodes:\s/);
});
