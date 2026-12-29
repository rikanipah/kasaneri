/** F06 汇总只认最终的实际到期学习日。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { summarizeReschedulePreview: summarize } = require('../dist/storage-test.cjs');

const plan = (id, beforeDueAt, afterDueAt, deckId = 'parent') =>
  ({ id, deckId, kind: 'planned', beforeDueAt, afterDueAt });
const skip = (id, reason, deckId = 'child') => ({ id, deckId, kind: 'skipped', reason });
const at = (d, h = 4) => Date.UTC(2030, 0, d, h);

test('F06 direct memberships, newly due subset, separate skip reasons and immutable input', () => {
  const rows = Object.freeze([
    { ...plan('a', at(4), at(3)), algorithmDueAt: at(6), buried: true },
    plan('b', at(4), at(2), 'child'),
    plan('c', at(3), at(2)),
    plan('d', at(4), at(5), 'child'),
    plan('e', at(3), at(4) - 1),
    plan('f', at(7), at(6)),
    skip('g', 'history-gap'), skip('h', 'missing-fast'), skip('i', 'invalid-state', 'other'),
    skip('j', 'invalid-interval', 'other'), skip('k', 'history-gap'),
  ].map(Object.freeze));
  const info = summarize(rows, at(3, 12), 4, ['empty', 'parent']);
  assert.deepEqual(info.total, {
    participating: 6, earlier: 4, later: 1, unchanged: 1, newlyDue: 2, skipped: 5,
    reasons: { 'history-gap': 2, 'missing-fast': 1, 'invalid-state': 1, 'invalid-interval': 1 },
  });
  assert.equal(info.deckCount, 4);
  assert.deepEqual(info.decks.map(x => [x.deckId, x.participating, x.newlyDue, x.skipped]), [
    ['child', 2, 1, 3], ['empty', 0, 0, 0], ['other', 0, 0, 2], ['parent', 4, 1, 0],
  ]);
  assert.deepEqual(summarize([...rows].reverse(), at(3, 12), 4, ['empty']), info);
  assert.equal(summarize([], at(3), 4).deckCount, 0);
});

test('F06 one millisecond either side of configured boundary changes the newly due count', () => {
  const next = at(4, 8);
  const rows = [plan('a', next, next - 1)];
  assert.equal(summarize(rows, next - 1, 8).total.newlyDue, 1);
  assert.equal(summarize(rows, next, 8).total.newlyDue, 0);
  assert.equal(summarize(rows, next - 1, 4).total.unchanged, 1);
});

for (const [date, hours] of [['2026-03-07', 23], ['2026-10-31', 25]]) {
  test('F06 UTC cutoffs on New York clock change of ' + hours + ' hours', () => {
    const tz = process.env.TZ;
    try {
      process.env.TZ = 'America/New_York';
      const start = Date.parse(date + 'T04:00:00Z');
      const end = start + 24 * 3600000;
      assert.equal(new Date(end).getUTCHours(), 4);
      const total = summarize([plan('a', end, end - 1), plan('b', end - 1, start)], start, 4).total;
      assert.equal(total.newlyDue, 1);
      assert.equal(total.unchanged, 1);
    } finally {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    }
  });
}

test('F06 rejects duplicated cards across groups, broken dates and unsupported rows', () => {
  const a = plan('a', at(2), at(3));
  for (const rows of [[a, skip('a', 'history-gap')], [skip('b', '__proto__')], [{...a, kind:'unknown'}],
    [{...a, deckId:''}], [{...a, id:''}]]) assert.throws(() => summarize(rows, at(1), 4), TypeError);
  for (const value of [NaN, Infinity, '1', {}, null, Number.MAX_SAFE_INTEGER])
    assert.throws(() => summarize([{...a, beforeDueAt:value}], at(1), 4), RangeError);
  for (const hour of [-1, 24, 0.5, null]) assert.throws(() => summarize([], at(1), hour), RangeError);
});

test('F06 rejects array and object reason codes without coercing them', () => {
  let touched = false;
  const fake = { toString() { touched = true; return 'history-gap'; } };
  for (const value of [['history-gap'], fake]) {
    assert.throws(() => summarize([skip('a', value)], at(1), 4), TypeError);
  }
  assert.equal(touched, false);
});

test('F06 validates explicit deck scope before consuming any plan rows', () => {
  let consumed = 0;
  function* stream() { consumed++; yield plan('a', at(2), at(1)); }
  const invalid = ['abc', '', new String('abc'), new Set(['p']), new Map(), null, 1, {}, new Uint8Array(),
    ['valid', null], ['p', ' '], Array(1), [['p']], (function* () { yield 'abc'; })()];
  for (const scope of invalid) assert.throws(() => summarize(stream(), at(1), 4, scope), TypeError);
  assert.equal(consumed, 0);
  const result = summarize(stream(), at(1), 4, Object.freeze(['abc', 'abc', 'parent']));
  assert.deepEqual(result.decks.map(d => d.deckId), ['abc', 'parent']);
  assert.equal(consumed, 1);
});

test('F06 refuses invalid even empty input containers but accepts typed row iterables', () => {
  for (const rows of [null, undefined, 0, {}, '', new String(''), new Map(), new Uint8Array(), [null], Array(1)])
    assert.throws(() => summarize(rows, at(1), 4), TypeError);
  for (const rows of require('node:vm').runInNewContext("[new Map(),new String('')]"))
    assert.throws(() => summarize(rows, at(1), 4), TypeError);
  const row = Object.freeze(plan('a', at(2), at(1)));
  const custom = { *[Symbol.iterator]() { yield row; } };
  const expected = summarize([row], at(1), 4);
  for (const rows of [new Set([row]), new Map([['a', row]]).values(), custom])
    assert.deepEqual(summarize(rows, at(1), 4), expected);
  assert.equal(summarize([], at(1), 4).deckCount, 0);
});

test('F06 refuses array-shaped records and planned records mixed with a skip reason', () => {
  const row = plan('a', at(2), at(1));
  for (const invalid of [Object.assign([], row), {...row, reason:'unknown'}, {...row, reason:'history-gap'}])
    assert.throws(() => summarize([invalid], at(1), 4), TypeError);
  assert.equal(summarize([{...row, eligible:false}], at(1), 4).total.participating, 1);
});
