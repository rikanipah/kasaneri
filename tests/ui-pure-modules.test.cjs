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
  diffTextSegments,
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

test('整表高亮要求单个锚点完整覆盖，局部、相邻与普通公式各自判定', () => {
  const placed = [
    { anchor: { nodeId: 'left' }, type: 'extract', from: 0, to: 19 },
    { anchor: { nodeId: 'right' }, type: 'cloze', from: 19, to: 35 },
  ];
  assert.equal(buildMathHighlight(placed, 10, 30, 'table'), undefined);
  assert.equal(buildMathHighlight(placed, 35, 40, 'table'), undefined);
  assert.equal(buildMathHighlight(placed, 10, 30).ids, 'left right');
  const covered = [
    { anchor: { nodeId: 'whole' }, type: 'extract', from: 0, to: 40 },
    { anchor: { nodeId: 'exact' }, type: 'prerequisite', from: 10, to: 30 },
    placed[1],
  ];
  assert.deepEqual(buildMathHighlight(covered, 10, 30, 'table'), {
    types: ['extract', 'prerequisite'], ids: 'whole', prerequisiteIds: 'exact',
  });
});

test('diffTextSegments 多处改文仅高亮改动片段，保护代理对且对大文本有界回退', () => {
  const before = ['首段旧文', '未变一', '未变二', '未变三', '尾段旧文'].join('\n');
  const after = ['首段新文', '未变一', '未变二', '未变三', '尾段新文'].join('\n');
  const segs = diffTextSegments(after, before);
  assert.equal(segs.map(s => s.text).join(''), after);
  assert.deepEqual(segs.filter(s => s.changed).map(s => s.text), ['新', '新']);
  const unchanged = segs.filter(s => !s.changed).map(s => s.text).join('');
  assert.ok(unchanged.includes('未变一\n未变二\n未变三'));

  const emoji = diffTextSegments('标记😀完成', '标记😁完成');
  assert.equal(emoji.map(s => s.text).join(''), '标记😀完成');
  assert.deepEqual(emoji.filter(s => s.changed).map(s => s.text), ['😀']);

  assert.deepEqual(diffTextSegments('', '非空'), []);
  assert.deepEqual(diffTextSegments('相同\n文本', '相同\n文本'), [{ text: '相同\n文本', changed: false }]);
  assert.deepEqual(diffTextSegments('仅本侧', ''), [{ text: '仅本侧', changed: true }]);

  const bigA = ['固定首行', ...Array.from({ length: 210 }, (_, i) => 'A' + i), '固定尾行'].join('\n');
  const bigB = ['固定首行', ...Array.from({ length: 210 }, (_, i) => 'B' + i), '固定尾行'].join('\n');
  const big = diffTextSegments(bigA, bigB);
  assert.equal(big.map(s => s.text).join(''), bigA);
  assert.equal(big[0].changed, false);
  assert.ok(big[0].text.startsWith('固定首行\n'));
  assert.equal(big.at(-1).changed, false);
  assert.ok(big.at(-1).text.endsWith('\n固定尾行'));
});
