const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BinaryHeap,
  assembleReadingPriorityQueue,
  assembleReviewPriorityQueue,
  clampPriority,
  disperseByAncestorPath,
  inheritPriority,
  priorityBucketWeight,
} = require('../dist/storage-test.cjs');

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('priority-queue: clampPriority 与 inheritPriority 严格遵循 0..9 钳制及祖先链首个有效值', () => {
  assert.equal(clampPriority(-3), 0);
  assert.equal(clampPriority(0), 0);
  assert.equal(clampPriority(3.6), 4);
  assert.equal(clampPriority(15), 9);
  assert.equal(clampPriority(NaN, 5), 5);
  assert.equal(inheritPriority([null, undefined, 2, 7]), 2);
  assert.equal(inheritPriority([null, undefined], 6), 6);
  assert.equal(inheritPriority([0, 9]), 0);
});

test('priority-queue: priorityBucketWeight 随 priorityRatio 单调且满足 R=1 等权、R=9 为 9:1', () => {
  assert.equal(priorityBucketWeight(1, 1), 1);
  assert.equal(priorityBucketWeight(9, 1), 1);
  assert.ok(Math.abs(priorityBucketWeight(1, 9) - 9) < 1e-9);
  assert.ok(Math.abs(priorityBucketWeight(9, 9) - 1) < 1e-9);
  for (let p = 1; p < 9; p++) {
    assert.ok(priorityBucketWeight(p, 9) > priorityBucketWeight(p + 1, 9));
  }
});

test('priority-queue: 绝对优先级 0 始终置顶，且在桶内保序出队', () => {
  const nowMs = 10_000_000;
  const reading = assembleReadingPriorityQueue(
    [
      { id: 'reg-1', priority: 1, dueAtMs: nowMs - 86_400_000, nextAtMs: nowMs },
      { id: 'abs-2', priority: 0, dueAtMs: nowMs - 1000, nextAtMs: nowMs },
      { id: 'abs-1', priority: 0, dueAtMs: nowMs - 500_000, nextAtMs: nowMs },
      { id: 'reg-9', priority: 9, dueAtMs: nowMs - 90_000_000, nextAtMs: nowMs },
    ],
    { nowMs, initialIntervalMs: 86_400_000, priorityRatio: 9, disperse: false, random: mulberry32(1) },
  );
  assert.deepEqual(reading.slice(0, 2).map(x => x.id), ['abs-1', 'abs-2']);

  const review = assembleReviewPriorityQueue(
    [
      { id: 'r-low', priority: 1, retrievability: 0.1 },
      { id: 'abs-b', priority: 0, retrievability: 0.8 },
      { id: 'abs-a', priority: 0, retrievability: 0.2 },
    ],
    { priorityRatio: 9, disperse: false, random: mulberry32(2) },
  );
  assert.deepEqual(review.map(x => x.id), ['abs-a', 'abs-b', 'r-low']);
});

test('priority-queue: 宽根单卡目录保持原紧急度顺序，不被无谓打乱', () => {
  const items = [
    { id: 'c1', pathIds: ['root', 'c1'] },
    { id: 'c2', pathIds: ['root', 'c2'] },
    { id: 'c3', pathIds: ['root', 'c3'] },
    { id: 'c4', pathIds: ['root', 'c4'] },
  ];
  assert.deepEqual(disperseByAncestorPath(items).map(x => x.id), ['c1', 'c2', 'c3', 'c4']);
});

test('priority-queue: 深层同父子卡均匀穿插不相邻扎堆', () => {
  const items = [
    { id: 'a1', pathIds: ['bookA', 'a1'] },
    { id: 'a2', pathIds: ['bookA', 'a2'] },
    { id: 'a3', pathIds: ['bookA', 'a3'] },
    { id: 'a4', pathIds: ['bookA', 'a4'] },
    { id: 'b1', pathIds: ['bookB', 'b1'] },
    { id: 'b2', pathIds: ['bookB', 'b2'] },
    { id: 'b3', pathIds: ['bookB', 'b3'] },
    { id: 'b4', pathIds: ['bookB', 'b4'] },
  ];
  const dispersed = disperseByAncestorPath(items);
  assert.equal(dispersed.length, 8);
  for (let i = 1; i < dispersed.length; i++) {
    assert.notEqual(dispersed[i - 1].pathIds[0], dispersed[i].pathIds[0], '相邻卡片不应来自同一父树');
  }
});

test('priority-queue: 确定性伪随机种子下轮盘赌抽样分布符合理论权重比', () => {
  const entries = [];
  for (let i = 0; i < 200; i++) {
    entries.push({ id: `p1-${i}`, priority: 1, retrievability: 0.5 });
    entries.push({ id: `p9-${i}`, priority: 9, retrievability: 0.5 });
  }
  const ordered = assembleReviewPriorityQueue(entries, {
    priorityRatio: 9,
    disperse: false,
    random: mulberry32(42),
  });
  const first100 = ordered.slice(0, 100);
  const p1Count = first100.filter(x => x.priority === 1).length;
  const p9Count = first100.filter(x => x.priority === 9).length;
  assert.ok(p1Count > p9Count * 4, `期望 p1 远多于 p9，实际 p1=${p1Count}, p9=${p9Count}`);
});

test('priority-queue: BinaryHeap 按比较器最小元素先出队', () => {
  const heap = new BinaryHeap((a, b) => a - b);
  for (const n of [5, 1, 9, 3, 7, 2]) heap.push(n);
  const out = [];
  while (heap.size > 0) out.push(heap.pop());
  assert.deepEqual(out, [1, 2, 3, 5, 7, 9]);
});
