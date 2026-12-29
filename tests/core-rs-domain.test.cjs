/** 阶段一跨端共享纯计算域（kn-domain）差分与契约验证测试：仅限 FSRS-6。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  getRustCore,
  dayStartMs,
  offsetStudyDayStart,
  studyDayInterval,
  studyDayIndex,
  validStudyDate,
  studyHistoryCutoff,
  resolveThreeLayerInterval,
  relativeOverdueRate,
  evaluateTodo,
  retimeTodo,
  todoOrigin,
  disperseByAncestorPath,
  balancedReviewDay,
  parseCardSearch,
  parseSearch,
} = require('../dist/storage-test.cjs');

test('kn-domain: 共享 Rust 核心加载就绪且支持统一 domainCallJson 分发', () => {
  const core = getRustCore();
  assert.ok(core, 'PC 端必须加载共享 Rust 核心');
  assert.equal(typeof core.domainCallJson, 'function');
  assert.equal(core.studyValidDate('2024-02-29'), true);
  assert.equal(core.studyValidDate('2025-02-29'), false);
  assert.equal(core.studyValidDate('0000-01-01'), false);
});

test('kn-domain: 本地学习日边界在夏令时跳空与重叠下与标准日历完全一致', () => {
  assert.equal(studyHistoryCutoff('2026-03-08', 2, 'America/New_York'), Date.parse('2026-03-08T07:00:00Z'));
  assert.equal(studyHistoryCutoff('2026-11-01', 1, 'America/New_York'), Date.parse('2026-11-01T05:00:00Z'));
  // 数字时区偏移（UTC+8 = 480 分钟）
  assert.equal(studyHistoryCutoff('2026-05-11', 4, 480), Date.parse('2026-05-10T20:00:00Z'));
  assert.equal(validStudyDate('2026-05-11'), true);
  assert.equal(validStudyDate('2026-02-30'), false);

  const now = new Date(2026, 4, 11, 10, 0, 0).getTime();
  const d0 = dayStartMs(now, 4);
  const d1 = offsetStudyDayStart(now, 4, 1);
  assert.equal(studyDayInterval(d0, d1, 4), 1);
  assert.equal(studyDayIndex(d1, 4) - studyDayIndex(d0, 4), 1);
});

test('kn-domain: 三层间隔与待办排程/优先度换档跨端一致', () => {
  const now = new Date(2026, 4, 11, 10, 0, 0).getTime();
  const layer = resolveThreeLayerInterval({
    baseNow: now,
    dayStartHour: 4,
    algorithmIntervalDays: 10,
    actualDays: 12,
    minimumDays: 1,
    maximumDays: 36500,
  });
  assert.equal(layer.algorithm.algorithmDays, 10);
  assert.equal(layer.actual.actualDays, 12);
  assert.equal(relativeOverdueRate(layer.actual.actualDueAt, layer, 4), 0.2);

  const origin = todoOrigin({
    readingInitialDays: 1,
    readingLaterDays: 1,
    newCardSortBaseDays: 1,
    readingPendingDays: 1,
  });
  const e1 = evaluateTodo(origin, null, 'read', 5, now, 4);
  assert.equal(e1.result.count, 1);
  assert.equal(e1.result.days.length, 11);
  const e2 = evaluateTodo(origin, e1, 'read', 5, e1.result.due, 4);
  assert.ok(e2.result.days[5] > e1.result.days[5]);
  const retimed = retimeTodo(e2.result, 10, e1.result.due, 4);
  assert.equal(retimed.priority, 10);
  assert.ok(retimed.due <= e2.result.due);
});

test('kn-domain: 树打散、负载均衡、配额、先修 DAG、批量接口与双端搜索语法均走 Rust 单一实现', () => {
  const core = getRustCore();
  const items = [
    { id: 'a1', pathIds: ['root', 'A', 'a1'] },
    { id: 'a2', pathIds: ['root', 'A', 'a2'] },
    { id: 'a3', pathIds: ['root', 'A', 'a3'] },
    { id: 'b1', pathIds: ['root', 'B', 'b1'] },
    { id: 'b2', pathIds: ['root', 'B', 'b2'] },
  ];
  const dispersed = disperseByAncestorPath(items).map(x => x.id);
  assert.equal(dispersed.length, 5);
  assert.equal(new Set(dispersed).size, 5);
  for (let i = 1; i < dispersed.length; i++) {
    assert.notEqual(dispersed[i - 1][0], dispersed[i][0]);
  }

  const chosen = balancedReviewDay({
    nodeId: 'c1',
    easyDays: [1, 1, 1, 1, 1, 1, 1],
    lower: 8,
    upper: 12,
    baseNow: new Date(2026, 4, 11, 10, 0).getTime(),
    hour: 4,
    reps: 3,
    ideal: 10,
    excludedDay: null,
    relatedOffsets: [],
    batchSize: 1,
    loadAt: off => (off === 10 ? 0 : 80),
  });
  assert.equal(chosen, 10);

  const topo = JSON.parse(
    core.domainCallJson(
      'prioritizePrerequisites',
      JSON.stringify({
        ids: ['parent', 'free', 'child'],
        edges: [{ prerequisiteId: 'child', dependentId: 'parent' }],
      }),
    ),
  );
  assert.deepEqual(topo, ['free', 'child', 'parent']);

  assert.deepEqual(parseCardSearch('@J @B on hold 质量分数'), {
    kinds: ['cloze'],
    tag: 'hold',
    text: '质量分数',
  });
  const simple = parseSearch('deck:日语 prop:ivl>=7 OR rated:7:1');
  assert.equal(simple.error, undefined);
  assert.equal(simple.terms.length, 4);

  const rich = JSON.parse(
    core.domainCallJson(
      'parseSearchAst',
      JSON.stringify({ query: '-(is:buried OR tag:hold) folder:数学 prop:priority>=8' }),
    ),
  );
  assert.equal(rich.error, undefined);
  assert.equal(rich.ast.type, 'and');
  assert.equal(rich.ast.items.length, 3);
  assert.equal(rich.ast.items[0].type, 'not');

  // 批量学习日偏移、批量计划间隔与紧凑牌组查表打散（单次跨桥，与单条调用严格一致）
  const batchOffsets = JSON.parse(
    core.domainCallJson(
      'studyDayOffsetsBatch',
      JSON.stringify({
        nowMs: Date.parse('2026-05-11T10:00:00+08:00'),
        hour: 4,
        offsets: [-1, 0, 1],
        tz: 'Asia/Shanghai',
      }),
    ),
  );
  assert.deepEqual(
    batchOffsets.map(o => o.dateKey),
    ['2026-05-10', '2026-05-11', '2026-05-12'],
  );
  const batchIvls = JSON.parse(
    core.domainCallJson(
      'scheduledIntervalDaysBatch',
      JSON.stringify({
        hour: 4,
        tz: 'Asia/Shanghai',
        items: [
          { state: { finalIntervalDays: 14, scheduledDays: 12, state: 2 }, queueDueAt: 0 },
          { state: { scheduledDays: 5, state: 0 }, queueDueAt: 0 },
        ],
      }),
    ),
  );
  assert.deepEqual(batchIvls, [14, 5]);
  const compactDispersed = JSON.parse(
    core.domainCallJson(
      'disperseByAncestorPath',
      JSON.stringify({
        deckPaths: [
          ['root', 'A'],
          ['root', 'B'],
        ],
        cardDecks: [0, 0, 0, 1, 1],
      }),
    ),
  );
  assert.deepEqual(
    compactDispersed.map(i => items[i].id),
    dispersed,
  );
});

test('kn-domain: prop:due 相对到期日边界按学习日差计算，覆盖切点、跨半天、夏令时与小数', () => {
  const core = getRustCore();
  assert.ok(core, 'PC 端必须加载共享 Rust 核心');
  const bounds = (nowMs, hour, op, value, tz) =>
    JSON.parse(core.domainCallJson('propDueBounds', JSON.stringify({ nowMs, hour, op, value, tz })));

  const tz = 'Asia/Shanghai';
  const dm1 = Date.parse('2026-05-14T04:00:00+08:00');
  const d0 = Date.parse('2026-05-15T04:00:00+08:00');
  const d1 = Date.parse('2026-05-16T04:00:00+08:00');
  const beforeCut = Date.parse('2026-05-15T03:59:00+08:00');

  // 切点前一分钟查询当天 04:00 到期：属于下一学习日
  assert.deepEqual(bounds(beforeCut, 4, '=', 1, tz), { kind: 'range', minInclusive: d0, maxExclusive: d1 });
  assert.deepEqual(bounds(beforeCut, 4, '=', 0, tz), { kind: 'range', minInclusive: dm1, maxExclusive: d0 });
  // 04:00 查询当天 04:00 到期为 0，查询当天 03:59 到期为 -1
  assert.deepEqual(bounds(d0, 4, '=', 0, tz), { kind: 'range', minInclusive: d0, maxExclusive: d1 });
  assert.deepEqual(bounds(d0, 4, '=', -1, tz), { kind: 'range', minInclusive: dm1, maxExclusive: d0 });
  const beforeDue = Date.parse('2026-05-15T03:59:00+08:00');
  assert.ok(beforeDue >= dm1 && beforeDue < d0);

  // 比较符边界映射
  assert.deepEqual(bounds(d0, 4, '<', 0, tz), { kind: 'before', maxExclusive: d0 });
  assert.deepEqual(bounds(d0, 4, '<=', 0, tz), { kind: 'before', maxExclusive: d1 });
  assert.deepEqual(bounds(d0, 4, '>', 0, tz), { kind: 'atLeast', minInclusive: d1 });
  assert.deepEqual(bounds(d0, 4, '>=', 0, tz), { kind: 'atLeast', minInclusive: d0 });
  assert.deepEqual(bounds(d0, 4, '!=', 0, tz), { kind: 'outsideRange', minInclusive: d0, maxExclusive: d1 });

  // 同一学习日相隔超过 12 小时：仍落在 0 的区间，不落入 1 的区间
  const now405 = Date.parse('2026-05-15T04:05:00+08:00');
  const lateDue = Date.parse('2026-05-16T03:55:00+08:00');
  const zero = bounds(now405, 4, '=', 0, tz);
  const one = bounds(now405, 4, '=', 1, tz);
  assert.ok(lateDue - now405 > 12 * 3600000);
  assert.ok(lateDue >= zero.minInclusive && lateDue < zero.maxExclusive);
  assert.ok(lateDue < one.minInclusive);

  // 夏令时：春季 23 小时仍为 +1，秋季 25 小时中 24h59m 仍为 0
  const ny = 'America/New_York';
  const springNow = Date.parse('2026-03-07T04:00:00-05:00');
  const springNext = Date.parse('2026-03-08T04:00:00-04:00');
  const springAfter = Date.parse('2026-03-09T04:00:00-04:00');
  assert.equal(springNext - springNow, 23 * 3600000);
  assert.deepEqual(bounds(springNow, 4, '=', 0, ny), {
    kind: 'range',
    minInclusive: springNow,
    maxExclusive: springNext,
  });
  assert.deepEqual(bounds(springNow, 4, '=', 1, ny), {
    kind: 'range',
    minInclusive: springNext,
    maxExclusive: springAfter,
  });
  const fallNow = Date.parse('2026-10-31T04:00:00-04:00');
  const fallNext = Date.parse('2026-11-01T04:00:00-05:00');
  const fallDue = Date.parse('2026-11-01T03:59:00-05:00');
  assert.equal(fallNext - fallNow, 25 * 3600000);
  assert.equal(fallDue - fallNow, (24 * 60 + 59) * 60 * 1000);
  assert.deepEqual(bounds(fallNow, 4, '=', 0, ny), {
    kind: 'range',
    minInclusive: fallNow,
    maxExclusive: fallNext,
  });
  assert.ok(fallDue >= fallNow && fallDue < fallNext);

  // 小数 RHS：等于非整数恒假，不等于非整数恒真，其余按整数学习日差边界取整
  assert.deepEqual(bounds(now405, 4, '=', 0.5, tz), { kind: 'alwaysFalse' });
  assert.deepEqual(bounds(now405, 4, '!=', 0.5, tz), { kind: 'alwaysTrue' });
  assert.deepEqual(bounds(now405, 4, '<=', 0.5, tz), { kind: 'before', maxExclusive: d1 });
  assert.deepEqual(bounds(now405, 4, '>', 0.5, tz), { kind: 'atLeast', minInclusive: d1 });
});
