// ===== 清除快照收敛与离线新增评价冲突：纯因果判定候选（未接入同步协议） =====
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  clearConflictKey,
  clearEventType,
  decideClearOfflineConflicts,
  latestClearSnapshots,
  planClearConflictChoice,
  planClearChoiceBatch,
} = require('../dist/storage-test.cjs');

const clone = value => JSON.parse(JSON.stringify(value));
const clear = (cardId, eventId, order, time, extra = {}) => ({
  cardId,
  eventId,
  order,
  time,
  type: clearEventType,
  explicitUser: true,
  ...extra,
});
const permutations = list => [list, [...list].reverse(), [...list, ...list]];

test('同卡连续清除两次只保留最后一次清除身份，且输入顺序不作证据', () => {
  const first = clear('A', 'clear-1', 1, 1000);
  const second = clear('A', 'clear-2', 2, 2000);
  const other = clear('B', 'clear-3', 1, 1500);
  const expected = {
    snapshots: [
      { cardId: 'A', time: 2000, type: clearEventType },
      { cardId: 'B', time: 1500, type: clearEventType },
    ],
    conflicts: [],
  };
  for (const input of permutations([first, second, other])) {
    const snapshot = clone(input);
    const result = latestClearSnapshots(input);
    assert.deepEqual(result, expected);
    assert.deepEqual(input, snapshot);
  }
});

test('第一次清除迟到并重复、以及旧事件混入，都不改变最后一次清除身份', () => {
  const first = clear('A', 'clear-1', 1, 1000);
  const second = clear('A', 'clear-2', 2, 2000);
  const late = latestClearSnapshots([second, first, first, second]);
  assert.deepEqual(late.snapshots, [{ cardId: 'A', time: 2000, type: clearEventType }]);
  assert.deepEqual(late.conflicts, []);
});

test('清除快照只有卡片 ID、时间与类型，不含事件 ID、顺序、正文或评分', () => {
  const result = latestClearSnapshots([clear('A', 'clear-1', 1, 1000)]);
  assert.deepEqual(Object.keys(result.snapshots[0]).sort(), ['cardId', 'time', 'type']);
});

test('非显式清除、重置与排程动作不产生清除快照', () => {
  const result = latestClearSnapshots([
    clear('A', 'queue-1', 1, 1000, { type: 'queue' }),
    clear('A', 'reset-1', 2, 2000, { type: 'resetMemory' }),
    clear('A', 'implicit-1', 3, 3000, { explicitUser: false }),
  ]);
  assert.deepEqual(result, { snapshots: [], conflicts: [] });
});

test('缺身份、缺顺序、缺时刻只报告冲突，不为受影响卡选结果', () => {
  for (const broken of [
    clear('A', '', 1, 1000),
    clear('A', 'clear-1', 0, 1000),
    clear('A', 'clear-1', 1, 0),
    clear('A', 'clear-1', 1.5, 1000),
  ]) {
    const result = latestClearSnapshots([broken, clear('B', 'clear-b', 1, 1500)]);
    assert.deepEqual(result.snapshots, [{ cardId: 'B', time: 1500, type: clearEventType }]);
    assert.equal(result.conflicts.length, 1);
    assert.equal(result.conflicts[0].cardId, 'A');
    assert.equal(result.conflicts[0].reason, 'missing-identity');
  }
});

test('同序、同刻与时钟逆行都保守报告冲突', () => {
  const sameOrder = latestClearSnapshots([clear('A', 'c1', 1, 1000), clear('A', 'c2', 1, 2000)]);
  assert.equal(sameOrder.snapshots.length, 0);
  assert.equal(sameOrder.conflicts[0].reason, 'duplicate-order');

  const sameTime = latestClearSnapshots([clear('A', 'c1', 1, 1000), clear('A', 'c2', 2, 1000)]);
  assert.equal(sameTime.snapshots.length, 0);
  assert.equal(sameTime.conflicts[0].reason, 'duplicate-time');

  const reversal = latestClearSnapshots([clear('A', 'c1', 1, 2000), clear('A', 'c2', 2, 1000)]);
  assert.equal(reversal.snapshots.length, 0);
  assert.equal(reversal.conflicts[0].reason, 'clock-reversal');
});

test('同一事件 ID 被两张卡复用时两卡都报冲突，身份变更也只报告', () => {
  const shared = latestClearSnapshots([clear('A', 'shared', 1, 1000), clear('B', 'shared', 1, 1000)]);
  assert.equal(shared.snapshots.length, 0);
  assert.deepEqual(
    shared.conflicts.map(entry => [entry.cardId, entry.reason]),
    [
      ['A', 'reused-identity'],
      ['B', 'reused-identity'],
    ],
  );
  const changed = latestClearSnapshots([clear('A', 'c1', 1, 1000), clear('A', 'c1', 1, 2000)]);
  assert.equal(changed.snapshots.length, 0);
  assert.equal(changed.conflicts[0].reason, 'reused-identity');
});

test('无法识别卡片时单列匿名冲突，不夹带正文', () => {
  const result = latestClearSnapshots([clear('', 'anon', 1, 1000)]);
  assert.deepEqual(result.snapshots, []);
  assert.deepEqual(result.conflicts, [{ cardId: null, reason: 'anonymous-card', eventIds: ['anon'] }]);
});

const clearIdentity = { cardId: 'A', clearEventId: 'C2', source: 'device-a' };
const rating = (eventId, source, value, order, cardId = 'A') => ({ cardId, ratingEventId: eventId, source, rating: value, order });
const observation = (ratingEventId, clearSawRating, ratingSawClear, extra = {}) => ({
  cardId: 'A',
  clearEventId: 'C2',
  ratingEventId,
  clearSawRating,
  ratingSawClear,
  ...extra,
});

test('清除前已见评分、评分时未见清除：保留清除且不返回旧评分内容', () => {
  const result = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G1', 'device-b', 3, 1)],
    observations: [observation('G1', true, false)],
  });
  assert.equal(result.reports.length, 0);
  assert.equal(result.decisions.length, 1);
  assert.equal(result.decisions[0].outcome, 'keep-cleared');
  assert.deepEqual(result.decisions[0].candidates, [{ kind: 'clear', cardId: 'A', clearEventId: 'C2' }]);
  assert.equal(JSON.stringify(result.decisions[0]).includes('"rating":3'), false);
});

test('双方明确互未见且不同来源：只报待选择，两个候选独立且不自动选择', () => {
  const input = {
    clear: clearIdentity,
    ratings: [rating('G2', 'device-b', 3, 1)],
    observations: [observation('G2', false, false)],
  };
  const snapshot = clone(input);
  const expected = [
    {
      key: clearConflictKey('A', 'C2', 'G2'),
      cardId: 'A',
      clearEventId: 'C2',
      ratingEventId: 'G2',
      outcome: 'user-choice-required',
      candidates: [
        { kind: 'clear', cardId: 'A', clearEventId: 'C2' },
        { kind: 'rating', cardId: 'A', ratingEventId: 'G2', rating: 3, order: 1 },
      ],
    },
  ];
  for (const ratings of permutations(input.ratings)) {
    for (const observations of permutations(input.observations)) {
      const result = decideClearOfflineConflicts({ clear: input.clear, ratings, observations });
      assert.deepEqual(result.decisions, expected);
      assert.deepEqual(result.reports, []);
    }
  }
  assert.deepEqual(input, snapshot);
});

test('已知清除后产生的正常评价判为超出本单，不误报冲突', () => {
  const result = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G4', 'device-b', 3, 1)],
    observations: [observation('G4', false, true)],
  });
  assert.deepEqual(result.reports, []);
  assert.equal(result.decisions[0].outcome, 'outside');
  assert.deepEqual(result.decisions[0].candidates, []);
});

test('双向互为已见只报告循环证据，不生成候选', () => {
  const result = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G5', 'device-b', 3, 1)],
    observations: [observation('G5', true, true)],
  });
  assert.deepEqual(result.decisions, []);
  assert.equal(result.reports[0].reason, 'cyclic-evidence');
});

test('缺观察事实、错误绑定、矛盾观察与矛盾重发都只报告', () => {
  const missing = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G6', 'device-b', 3, 1)],
    observations: [],
  });
  assert.deepEqual(missing.decisions, []);
  assert.equal(missing.reports[0].reason, 'missing-observation');

  const misbound = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G7', 'device-b', 3, 1)],
    observations: [observation('G7', false, false, { cardId: 'Z' })],
  });
  assert.deepEqual(misbound.decisions, []);
  assert.equal(misbound.reports[0].reason, 'misbound-observation');

  const contradictoryObservation = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G8', 'device-b', 3, 1)],
    observations: [observation('G8', false, false), observation('G8', true, false)],
  });
  assert.deepEqual(contradictoryObservation.decisions, []);
  assert.equal(contradictoryObservation.reports[0].reason, 'contradictory-observation');

  const contradictoryResend = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G9', 'device-b', 3, 1), rating('G9', 'device-b', 2, 1)],
    observations: [observation('G9', false, false)],
  });
  assert.deepEqual(contradictoryResend.decisions, []);
  assert.equal(contradictoryResend.reports[0].reason, 'contradictory-resend');
});

test('同来源且无法排序时只报告，不自动选择', () => {
  const result = decideClearOfflineConflicts({
    clear: { cardId: 'A', clearEventId: 'C2', source: 'device-a' },
    ratings: [rating('G10', 'device-a', 3, 1)],
    observations: [observation('G10', false, false)],
  });
  assert.deepEqual(result.decisions, []);
  assert.equal(result.reports[0].reason, 'same-source-unordered');
});

test('不同卡的评分被排除，不同评分事件各自独立判定、不合并', () => {
  const result = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G2', 'device-b', 3, 1), rating('G3', 'device-b', 2, 2), rating('X1', 'device-b', 4, 1, 'B')],
    observations: [observation('G2', false, false), observation('G3', false, false)],
  });
  assert.deepEqual(
    result.decisions.map(entry => [entry.ratingEventId, entry.outcome]),
    [
      ['G2', 'user-choice-required'],
      ['G3', 'user-choice-required'],
    ],
  );
  assert.notEqual(result.decisions[0].key, result.decisions[1].key);
  assert.deepEqual(result.reports, []);
});

test('同批按评分事件身份去重，跨批返回稳定冲突键', () => {
  const build = () =>
    decideClearOfflineConflicts({
      clear: clearIdentity,
      ratings: [rating('G2', 'device-b', 3, 1), rating('G2', 'device-b', 3, 1)],
      observations: [observation('G2', false, false)],
    });
  const first = build(),
    second = build();
  assert.equal(first.decisions.length, 1);
  assert.equal(first.decisions[0].key, second.decisions[0].key);
  assert.equal(first.decisions[0].key, 'clear-conflict:A|C2|G2');
});

test('A/B 角色交换后判定不变；判断不依赖送达顺序与重算顺序', () => {
  const base = {
    clear: { cardId: 'A', clearEventId: 'C2', source: 'device-a' },
    ratings: [rating('G2', 'device-b', 3, 1)],
    observations: [observation('G2', false, false)],
  };
  const swapped = {
    clear: { cardId: 'A', clearEventId: 'C2', source: 'device-b' },
    ratings: [rating('G2', 'device-a', 3, 1)],
    observations: [observation('G2', false, false)],
  };
  const forward = decideClearOfflineConflicts(base),
    reverse = decideClearOfflineConflicts(swapped);
  assert.equal(forward.decisions[0].outcome, 'user-choice-required');
  assert.equal(reverse.decisions[0].outcome, 'user-choice-required');
  assert.equal(forward.decisions[0].key, reverse.decisions[0].key);

  const reordered = decideClearOfflineConflicts({
    ...base,
    ratings: [rating('G2', 'device-b', 3, 99)],
  });
  assert.equal(reordered.decisions[0].outcome, 'user-choice-required');
  assert.deepEqual(reordered.decisions[0].candidates, forward.decisions[0].candidates.map(entry =>
    entry.kind === 'rating' ? { ...entry, order: 99 } : entry,
  ));
});

test('缺可信清除身份时零候选、零自动选择', () => {
  for (const broken of [
    { cardId: 'A', clearEventId: '', source: 'device-a' },
    { cardId: '', clearEventId: 'C2', source: 'device-a' },
    { cardId: 'A', clearEventId: 'C2', source: '' },
  ]) {
    const result = decideClearOfflineConflicts({
      clear: broken,
      ratings: [rating('G2', 'device-b', 3, 1)],
      observations: [observation('G2', false, false)],
    });
    assert.deepEqual(result.decisions, []);
    assert.equal(result.reports[0].reason, 'no-trusted-clear-identity');
  }
});

test('三路选择：暂不选择与舍弃零有效写入，保留新增事实按显式顺序重算', () => {
  const decision = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G2', 'device-b', 3, 2)],
    observations: [observation('G2', false, false)],
  }).decisions[0];

  const defer = planClearConflictChoice(decision, 'defer');
  assert.deepEqual([defer.writes, defer.replays, defer.report], [[], [], null]);

  const discard = planClearConflictChoice(decision, 'discard');
  assert.deepEqual([discard.writes, discard.replays, discard.report], [[], [], null]);

  const keep = planClearConflictChoice(decision, 'keep-new-facts');
  assert.equal(keep.report, null);
  assert.deepEqual(
    keep.replays.map(entry => entry.ratingEventId),
    ['G2'],
  );
  assert.deepEqual(keep.writes, keep.replays);
  assert.equal(JSON.stringify(keep).includes('beforeState'), false);
  assert.equal(JSON.stringify(keep).includes('stability'), false);

  const two = planClearConflictChoice(
    {
      key: 'clear-conflict:A|C2|G2',
      cardId: 'A',
      clearEventId: 'C2',
      ratingEventId: 'G2',
      outcome: 'user-choice-required',
      candidates: [
        { kind: 'clear', cardId: 'A', clearEventId: 'C2' },
        { kind: 'rating', cardId: 'A', ratingEventId: 'G3', rating: 2, order: 2 },
        { kind: 'rating', cardId: 'A', ratingEventId: 'G2', rating: 3, order: 1 },
      ],
    },
    'keep-new-facts',
  );
  assert.deepEqual(
    two.replays.map(entry => entry.ratingEventId),
    ['G2', 'G3'],
  );
});

test('保留新增事实缺显式重算顺序或顺序并列时零写入并只报告', () => {
  const build = order =>
    decideClearOfflineConflicts({
      clear: clearIdentity,
      ratings: [rating('G2', 'device-b', 3, order)],
      observations: [observation('G2', false, false)],
    }).decisions[0];
  const missing = planClearConflictChoice(build(undefined), 'keep-new-facts');
  assert.deepEqual([missing.writes, missing.replays], [[], []]);
  assert.equal(missing.report.reason, 'missing-replay-order');

  const pending = decideClearOfflineConflicts({
    clear: clearIdentity,
    ratings: [rating('G1', 'device-b', 3, 1)],
    observations: [observation('G1', true, false)],
  }).decisions[0];
  const notPending = planClearConflictChoice(pending, 'discard');
  assert.deepEqual([notPending.writes, notPending.replays], [[], []]);
  assert.equal(notPending.report.reason, 'not-pending');

  const tied = planClearConflictChoice(
    {
      key: 'clear-conflict:A|C2|G2',
      cardId: 'A',
      clearEventId: 'C2',
      ratingEventId: 'G2',
      outcome: 'user-choice-required',
      candidates: [
        { kind: 'rating', cardId: 'A', ratingEventId: 'G2', rating: 3, order: 1 },
        { kind: 'rating', cardId: 'A', ratingEventId: 'G3', rating: 2, order: 1 },
      ],
    },
    'keep-new-facts',
  );
  assert.deepEqual([tied.writes, tied.replays], [[], []]);
  assert.equal(tied.report.reason, 'duplicate-replay-order');
});

test('非法选择不得跌入保留新增评价分支', () => {
  const decision = decideClearOfflineConflicts({
    clear: clearIdentity, ratings: [rating('G', 'phone', 3, 1)], observations: [observation('G', false, false)],
  }).decisions[0];
  const result = planClearConflictChoice(decision, 'junk');
  assert.deepEqual(result.replays, []);
  assert.equal(result.report.reason, 'invalid-choice');
});

test('冲突键中分隔符不会造成不同卡片或不同清除身份碰撞', () => {
  assert.notEqual(clearConflictKey('A|B', 'C', 'D'), clearConflictKey('A', 'B|C', 'D'));
  assert.notEqual(clearConflictKey('A|B', 'C', 'D'), clearConflictKey('A%7CB', 'C', 'D'));
});

test('无效评分不进入重算候选', () => {
  for (const value of [0, 1.5, 5]) {
    const result = decideClearOfflineConflicts({
      clear: clearIdentity, ratings: [rating('G', 'phone', value, 1)], observations: [observation('G', false, false)],
    });
    assert.equal(result.decisions.length, 0);
    assert.equal(result.reports.length, 1);
  }
});

const batchState = (ratings, effective = [], settled = []) => ({
  evidence: {
    clear: clearIdentity,
    ratings,
    observations: ratings.map(r => observation(r.ratingEventId, false, false)),
  },
  disputed: false,
  effective,
  settled: new Map(settled),
});
const request = (ids, choice = 'keep-new-facts') => ({ cardId: 'A', clearEventId: 'C2', ids, choice });
function blocked(state, req, expected) {
  const before = structuredClone(state);
  assert.deepEqual(planClearChoiceBatch(state, req), { status: expected, ids: [], replays: [] });
  assert.deepEqual(state, before);
}

test('同源两条评分按显式顺序重算，只返回评分事实，舍弃不重算', () => {
  const a = rating('a', 'phone', 3, 2);
  const z = rating('z', 'phone', 1, 1);
  const state = batchState([{ ...a, beforeState: 'old' }, z, z]);
  const before = structuredClone(state);
  assert.deepEqual(planClearChoiceBatch(state, request(['a', 'z'])).replays, [z, a]);
  assert.deepEqual(planClearChoiceBatch(state, request(['z'], 'discard')), { status: 'ready', ids: ['z'], replays: [] });
  assert.deepEqual(state, before);
});

test('两个或三个来源混批及分批保留均不推断全局重算顺序', () => {
  for (const order of [1, 2]) {
    const a = rating('a', 'phone', 3, 1);
    const z = rating('z', 'pad', 1, order);
    const third = rating('third', 'watch', 2, 3);
    for (const [first, late] of [[a, z], [z, a]]) {
      const state = batchState([late, third], [first], [[first.ratingEventId, 'keep-new-facts']]);
      for (const ids of [[late.ratingEventId], ['third'], ['third', late.ratingEventId], ['z', 'a']])
        blocked(state, request(ids), 'requires-global-order');
      assert.equal(planClearChoiceBatch(state, request([late.ratingEventId], 'discard')).status, 'ready');
    }
    blocked(batchState([a, z]), request(['a', 'z']), 'requires-global-order');
    blocked(batchState([a], [z]), request(['a']), 'requires-global-order');
  }
});

test('同源重算顺序重复、缺失或评分未绑定时不输出部分计划', () => {
  const a = rating('a', 'phone', 3, 1);
  const z = rating('z', 'phone', 1, 1);
  blocked(batchState([a, z]), request(['a', 'z']), 'ambiguous-order');
  blocked(batchState([a], [z]), request(['a']), 'ambiguous-order');
  blocked(batchState([{ ...a, order: undefined }]), request(['a']), 'ambiguous-order');
  blocked(batchState([a]), request(['a', 'z']), 'incomplete');
  blocked(batchState([a, { ...a, rating: 2 }]), request(['a']), 'incomplete');
  const missing = batchState([a]);
  missing.evidence.observations = [];
  blocked(missing, request(['a']), 'incomplete');
});

test('迟到暂缓和非法选择不冻结已决，只有相反的有效决定构成争议', () => {
  for (const choice of ['discard', 'keep-new-facts']) {
    const effective = choice === 'discard' ? [] : [rating('a', 'phone', 1, 1)];
    const state = batchState([rating('z', 'phone', 2, 2)], effective, [['a', choice]]);
    blocked(state, request(['a'], choice), 'duplicate');
    for (const ids of [['a'], ['z'], ['a', 'z']]) {
      blocked(state, request(ids, 'defer'), 'deferred');
      blocked(state, request(ids, 'junk'), 'invalid');
    }
    blocked(state, request(['a'], choice === 'discard' ? 'keep-new-facts' : 'discard'), 'dispute');
    blocked({ ...state, disputed: true }, request(['z']), 'frozen');
    assert.deepEqual(planClearChoiceBatch(state, request(['a', 'z'], choice)).ids, ['z']);
  }
});

test('旧清除、跨卡、重复编号和循环证据均不进入本轮裁决', () => {
  const state = batchState([rating('a', 'phone', 3, 1)]);
  blocked(state, { ...request(['a']), clearEventId: 'C1' }, 'stale');
  blocked(state, { ...request(['a']), cardId: 'B' }, 'stale');
  blocked(state, request(['a', 'a']), 'invalid');
  state.evidence.observations = [observation('a', true, true)];
  blocked(state, request(['a']), 'incomplete');
});

test('已保留的评分缺少来源事实时不得用后到批次绕过顺序校验', () => {
  const state = batchState([rating('z', 'pad', 2, 2)], [], [['a', 'keep-new-facts']]);
  blocked(state, request(['z']), 'incomplete');
});

test('逆序分批保留只新增第一条，完整重算与一次保留两条一致', () => {
  const one = rating('r1', 'phone', 3, 1);
  const two = rating('r2', 'phone', 1, 2);
  const together = planClearChoiceBatch(batchState([one, two]), request(['r2', 'r1']));
  const later = batchState([one, two], [{ ...two, stability: 9 }], [['r2', 'keep-new-facts']]);
  const plan = planClearChoiceBatch(later, request(['r1']));
  assert.deepEqual(plan.ids, ['r1']);
  assert.deepEqual(plan.replays, [one]);
  assert.deepEqual(plan.fullReplay, [one, two]);
  assert.deepEqual(plan.fullReplay, together.fullReplay);
});

test('已生效评分异常、来源非法和与证据不一致时拒绝重算', () => {
  const one = rating('r1', 'phone', 3, 1);
  const two = rating('r2', 'phone', 1, 2);
  for (const bad of [{ rating: 5 }, { source: 42 }, { rating: 2 }, { order: 3 }, { cardId: 'B' }]) {
    const state = batchState([one, two], [{ ...two, ...bad }], [['r2', 'keep-new-facts']]);
    blocked(state, request(['r1']), bad.order ? 'ambiguous-order' : 'incomplete');
  }
  blocked(batchState([one], [two], [['r2', 'discard']]), request(['r1']), 'incomplete');
  blocked(batchState([one], [one]), request(['r1'], 'discard'), 'incomplete');
  blocked(batchState([one], [], [['r1', 'keep-new-facts']]), request(['r1']), 'incomplete');
});

test('空请求、稀疏编号、非法决定以及缺失的混合反选不能冻结或变更事实', () => {
  const one = rating('r1', 'phone', 3, 1);
  const state = batchState([one], [one], [['r1', 'keep-new-facts']]);
  blocked(state, null, 'invalid');
  blocked(state, request(new Array(1)), 'invalid');
  blocked(state, request(['r1', 'missing'], 'discard'), 'incomplete');
  blocked(batchState([one], [], [['r1', 'junk']]), request(['r1']), 'invalid');
});

test('单项计划拒绝候选被篡改成评分 99', () => {
  const decision = decideClearOfflineConflicts(batchState([rating('r1', 'phone', 3, 1)]).evidence).decisions[0];
  decision.candidates.find(c => c.kind === 'rating').rating = 99;
  const plan = planClearConflictChoice(decision, 'keep-new-facts');
  assert.deepEqual([plan.writes, plan.replays], [[], []]);
  assert.equal(plan.report.reason, 'invalid-candidate');
});
