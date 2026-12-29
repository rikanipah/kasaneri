const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const core = require(process.env.KASANERI_CORE_PATH
  ? path.resolve(process.env.KASANERI_CORE_PATH)
  : path.join(__dirname, '../native', `kasaneri-core.${process.platform}-${process.arch}.node`));

function judge(order) {
  const input = { partition: 'todo', base: [], local: [{ id: 'A', order }], remote: [] };
  return JSON.parse(core.domainCallJson('judgeTreeConflict', JSON.stringify(input)));
}

test('judgeTreeConflict 原生入口保留 order 的安全整数上下限', () => {
  for (const order of [Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER]) {
    assert.equal(judge(order).merged[0].order, order);
  }
});

test('judgeTreeConflict 原生入口拒绝 order 两端越界', () => {
  for (const order of [Number.MIN_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => judge(order), /local\[0\]\.order/);
  }
});

test('四个同父节点的 576 对排列：差异仅标记真正参与逆序的节点', () => {
  const ids = ['A', 'B', 'C', 'D'];
  function permutations(xs) {
    return xs.length ? xs.flatMap(x => permutations(xs.filter(y => y !== x)).map(rest => [x, ...rest])) : [[]];
  }
  const orders = permutations(ids);
  const tree = (xs, offset) => xs.map((id, i) => ({ id, order: offset + i * 5 }));
  for (const local of orders) for (const remote of orders) {
    const input = { partition: 'todo', base: tree(ids, 0), local: tree(local, -10), remote: tree(remote, 32) };
    const out = JSON.parse(core.domainCallJson('judgeTreeConflict', JSON.stringify(input)));
    const expected = String(local) === String(ids) ? (String(remote) === String(ids) ? 'unchanged' : 'adoptRemote')
      : String(remote) === String(ids) ? 'adoptLocal' : String(local) === String(remote) ? 'identical' : 'conflict';
    assert.equal(out.status, expected);
    if (expected === 'conflict') {
      const changed = ids.filter(x => ids.some(y =>
        (local.indexOf(x) - local.indexOf(y)) * (remote.indexOf(x) - remote.indexOf(y)) < 0));
      assert.deepEqual(out.diffMarks.map(m => m.id), changed);
    }
  }
});
