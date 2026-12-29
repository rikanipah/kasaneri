// 清除裁决的展示版本、复核范围及拒绝旧确认时的零写入保证。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
  prepareClearChoiceConfirmation: prepare,
  confirmClearChoiceBatch: confirm,
  planClearChoiceBatch: preview,
} = require('../dist/storage-test.cjs');

function scenario(choice = 'keep-new-facts') {
  const cardId = 'A', clearEventId = 'C2';
  const fact = (ratingEventId, order, rating) => ({ cardId, ratingEventId, source: 'phone', order, rating });
  const ratings = [fact('one', 1, 3), fact('three', 3, 4)];
  const state = {
    evidence: {
      clear: { cardId, clearEventId, source: 'desktop' },
      ratings,
      observations: ratings.map(r => ({
        cardId, clearEventId, ratingEventId: r.ratingEventId, clearSawRating: false, ratingSawClear: false,
      })),
    },
    settled: new Map([['two', 'keep-new-facts'], ['old', 'discard']]),
    effective: [fact('two', 2, 1)],
    disputed: false,
  };
  const request = { cardId, clearEventId, choice, ids: ['three', 'one'] };
  const revision = 10;
  const token = prepare(state, request, revision);
  assert.match(token, /^[0-9a-f]{64}$/);
  return { state, request, revision, token };
}

function reject(input, status = 'stale') {
  const before = structuredClone(input);
  const { state, request, revision, token } = input;
  assert.deepEqual(confirm(state, request, revision, token), { status, ids: [], replays: [] });
  assert.deepEqual(input, before);
}

test('编号不变但评分变化，旧确认拒绝，重新确认仅新增两条并返回完整三条顺序', () => {
  const data = scenario();
  const { state, request, revision, token } = data;
  state.evidence.ratings[0].rating = 4;
  assert.equal(preview(state, request).status, 'ready');
  reject(data);
  const fresh = prepare(state, request, revision + 1);
  assert.notEqual(fresh, token);
  const plan = confirm(state, request, revision + 1, fresh);
  assert.equal(plan.status, 'ready');
  assert.deepEqual(plan.replays.map(r => r.order), [1, 3]);
  assert.deepEqual(plan.fullReplay.map(r => r.rating), [4, 1, 4]);
});

for (const [name, alter] of [
  ['清除已见评价', s => { s.evidence.observations[0].clearSawRating = true; }],
  ['评价已见清除', s => { s.evidence.observations[1].ratingSawClear = true; }],
  ['观察缺失', s => s.evidence.observations.pop()],
  ['来源变化', s => { s.evidence.ratings[0].source = 'pad'; }],
  ['顺序互换', s => { s.evidence.ratings[0].order = 3; s.evidence.ratings[1].order = 1; }],
  ['有效事实改变', s => { s.effective[0].rating = 3; }],
  ['已决集合增加', s => s.settled.set('one', 'discard')],
  ['旧决定被替换', s => s.settled.set('old', 'keep-new-facts')],
  ['争议冻结', s => { s.disputed = true; }],
  ['清除身份变化', s => { s.evidence.clear.clearEventId = 'C3'; }],
  ['清除来源变化', s => { s.evidence.clear.source = 'pad'; }],
  ['候选集合缩小', (_, r) => r.ids.pop()],
  ['选择反转', (_, r) => { r.choice = r.choice === 'discard' ? 'keep-new-facts' : 'discard'; }],
  ['卡片变化', (_, r) => { r.cardId = 'B'; }],
]) {
  test(name + '后保留与舍弃的旧确认均不能发出写入计划', () => {
    for (const choice of ['discard', 'keep-new-facts']) {
      const data = scenario(choice);
      alter(data.state, data.request);
      reject(data);
    }
  });
}

test('版本前进后即使内容回到原值也拒绝旧确认', () => {
  const data = scenario();
  data.state.evidence.ratings[0].rating = 1;
  data.state.evidence.ratings[0].rating = 3;
  data.revision += 2;
  reject(data);
});

test('集合遍历次序变化不影响确认，重算仅依显式顺序', () => {
  const { state, request, revision, token } = scenario();
  state.evidence.ratings.reverse();
  state.evidence.observations.reverse();
  state.settled = new Map([...state.settled].reverse());
  request.ids.reverse();
  assert.equal(prepare(state, request, revision), token);
  assert.deepEqual(confirm(state, request, revision, token).fullReplay.map(r => r.order), [1, 2, 3]);
});

test('缺少摘要、伪造摘要、非法版本与无效载荷不开放确认', () => {
  const data = scenario();
  for (const token of [null, undefined, '', 5, 'invalid']) reject({ ...data, token }, 'invalid');
  reject({ ...data, token: '0'.repeat(64) });
  for (const revision of [-1, NaN, 1.5, Number.MAX_SAFE_INTEGER + 1, undefined]) {
    assert.equal(prepare(data.state, data.request, revision), null);
    reject({ ...data, revision });
  }
  for (const req of [null, { ...data.request, choice: 'defer' }, { ...data.request, ids: new Array(1) }]) {
    assert.equal(prepare(data.state, req, data.revision), null);
    reject({ ...data, request: req });
  }
  data.state.evidence.observations[0].ratingSawClear = 0;
  assert.equal(prepare(data.state, data.request, data.revision), null);
  reject(data);
});

test('无序多来源不生成确认，用户选择舍弃时只输出决定编号', () => {
  const { state, request, revision } = scenario();
  state.evidence.ratings[0].source = 'pad';
  assert.equal(prepare(state, request, revision), null);
  const discard = { ...request, choice: 'discard' };
  const token = prepare(state, discard, revision);
  assert.deepEqual(confirm(state, discard, revision, token), { status: 'ready', ids: request.ids, replays: [] });
});

test('06-03 部分已处理后重新确认仅应用未处理项，同批已决项不重复重放', () => {
  const { state, request, revision } = scenario('keep-new-facts');
  // 模拟 one 已在先前一次确认中被保留并写入 effective，请求仍带 ['three', 'one']
  const one = state.evidence.ratings.find(r => r.ratingEventId === 'one');
  state.settled.set('one', 'keep-new-facts');
  state.effective.push({ ...one });
  const freshToken = prepare(state, request, revision + 1);
  assert.match(freshToken, /^[0-9a-f]{64}$/);
  const plan = confirm(state, request, revision + 1, freshToken);
  assert.equal(plan.status, 'ready');
  assert.deepEqual(plan.ids, ['three']);
  assert.deepEqual(plan.replays.map(r => r.ratingEventId), ['three']);
  assert.deepEqual(plan.fullReplay.map(r => r.ratingEventId), ['one', 'two', 'three']);
});
