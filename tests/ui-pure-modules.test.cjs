const assert = require('node:assert/strict');
const { test } = require('node:test');
const { Text } = require('@codemirror/state');
const {
  ACTION_NAMES,
  getDocScanCache,
  clampTreeSplit,
  shouldUseFastSyntaxMode,
  mergeIntervals,
  unhydratedGaps,
  IntervalSet,
  getPlacedMaxSpan,
  buildMathHighlight,
} = require('../dist/storage-test.cjs');

test('editor-decorations WeakMap 缓存：同一不可变 Text 对象命中同一缓存引用，编辑后新 Text 自动失效重算', () => {
  const doc1 = Text.of([
    '行内公式 $E = mc^2$ 与占位符 [...] 和 […]',
    '  缩进行内容',
    '$$',
    'a^2 + b^2 = c^2',
    '$$',
  ]);
  const first = getDocScanCache(doc1);
  const second = getDocScanCache(doc1);
  assert.equal(first, second, '光标移动/选区变化复用同一 Text 实例时应直接命中 WeakMap 缓存');
  assert.equal(first.formulas.length, 2);
  assert.equal(first.formulas[0].raw, '$E = mc^2$');
  assert.equal(first.formulas[1].raw, '$$\na^2 + b^2 = c^2\n$$');
  assert.equal(first.clozes.length, 2);
  assert.equal(first.indents.length, 1);
  assert.equal(first.indents[0].leading, '  ');

  const doc2 = doc1.replace(0, 0, Text.of(['新增前缀 ']));
  const updated = getDocScanCache(doc2);
  assert.notEqual(updated, first, '文档编辑产生新 Text 实例时应自动重算');
  assert.equal(updated.formulas[0].from, first.formulas[0].from + 5);
  assert.equal(updated.clozes[0].from, first.clozes[0].from + 5);
});

test('tree-splitter 分栏比例钳制与四舍五入', () => {
  assert.equal(clampTreeSplit(0), 15);
  assert.equal(clampTreeSplit(-20), 15);
  assert.equal(clampTreeSplit(100), 85);
  assert.equal(clampTreeSplit(62.4), 62);
  assert.equal(clampTreeSplit(62.6), 63);
});

test('IPC ACTION_NAMES 清单无重复且覆盖核心与主进程动作', () => {
  const unique = new Set(ACTION_NAMES);
  assert.equal(unique.size, ACTION_NAMES.length, 'ACTION_NAMES 不得包含重复动作名');
  for (const name of ['get', 'save', 'settingSet', 'reviewGrade', 'openPath', 'importAnkiBundle']) {
    assert.ok(unique.has(name), `ACTION_NAMES 应包含 ${name}`);
  }
});


test('shouldUseFastSyntaxMode 多维极速门控：字符、行数与公式标记阈值', () => {
  assert.equal(shouldUseFastSyntaxMode('短文本 $x$'), false);
  assert.equal(shouldUseFastSyntaxMode('a'.repeat(300_001)), true);
  assert.equal(shouldUseFastSyntaxMode('a\n'.repeat(12_050)), true);
  assert.equal(shouldUseFastSyntaxMode('x$y$z123'.repeat(3_100)), true);
  assert.equal(shouldUseFastSyntaxMode('x\\[y\\]z123'.repeat(3_100)), true);
  assert.equal(shouldUseFastSyntaxMode('普通段落文本\n'.repeat(4_000)), false);
});

test('mergeIntervals / unhydratedGaps / IntervalSet 区间合并与缺口计算', () => {
  assert.deepEqual(mergeIntervals([[10, 20], [5, 5], [0, 8], [8, 12], [25, 30]]), [[0, 20], [25, 30]]);
  assert.deepEqual(unhydratedGaps([[0, 20], [30, 50]], 10, 60), [[20, 30], [50, 60]]);
  assert.deepEqual(unhydratedGaps([[0, 100]], 10, 90), []);
  assert.deepEqual(unhydratedGaps([], 5, 15), [[5, 15]]);

  const set = new IntervalSet();
  set.add(20, 30);
  set.add(5, 10);
  set.add(12, 18);
  assert.equal(set.overlaps(9, 13), true);
  assert.equal(set.overlaps(10, 12), false);
  assert.equal(set.hasExact(12, 18), true);
  assert.equal(set.hasExact(12, 19), false);
});

test('buildMathHighlight 结合 maxSpan 二分下界不漏检跨超长锚点并区分先修类型', () => {
  const placed = [
    { anchor: { nodeId: 'long-extract' }, type: 'extract', from: 0, to: 1000 },
    { anchor: { nodeId: 'mid-cloze' }, type: 'cloze', from: 100, to: 120 },
    { anchor: { nodeId: 'near-pre' }, type: 'prerequisite', from: 940, to: 970 },
    { anchor: { nodeId: 'after' }, type: 'topic', from: 980, to: 990 },
  ];
  assert.equal(getPlacedMaxSpan(placed), 1000);
  const hit = buildMathHighlight(placed, 950, 960);
  assert.ok(hit);
  assert.deepEqual(hit.types, ['extract', 'prerequisite']);
  assert.equal(hit.ids, 'long-extract');
  assert.equal(hit.prerequisiteIds, 'near-pre');
  assert.equal(buildMathHighlight(placed, 1000, 1010), undefined);
});
