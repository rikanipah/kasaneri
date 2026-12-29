const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const mod = { exports: {} };
const result = buildSync({
  stdin: {
    contents: `
 export { judgeTreeConflict } from './src/sync/conflicts/tree-judge';
 export { callRustDomain } from './src/core/rust-core';
`,
    resolveDir: process.cwd(),
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  loader: { '.md': 'text' },
});
new Function('module', 'require', result.outputFiles[0].text)(mod, require);
const { judgeTreeConflict, callRustDomain } = mod.exports;

const node = (id, parent = null, order = 0) => ({ id, parent, order, deleted: false });
const dead = id => ({ id, parent: null, order: 0, deleted: true });
const args = (partition, base, local, remote) => ({ partition, base, local, remote });
const ab = () => [node('A'), node('B', null, 1)];
const mergedIds = out => (out.merged || []).map(n => n.id);
const mergedIdsOrdered = out => [...(out.merged || [])].sort((a, b) => a.order - b.order).map(n => n.id);
const mark = (out, id) => out.diffMarks.find(m => m.id === id);

test('未改：三分区返回 unchanged 并保留缺省值与父子字段', () => {
  for (const partition of ['todo', 'system', 'memory']) {
    const out = judgeTreeConflict(args(partition, ab(), ab(), ab()));
    assert.equal(out.partition, partition);
    assert.equal(out.status, 'unchanged');
    assert.deepEqual(mergedIds(out), ['A', 'B']);
    assert.deepEqual(out.diffMarks, []);
    assert.deepEqual(out.issues, []);
    assert.equal(out.merged[0].parent, null);
    assert.equal(out.merged[0].deleted, false);
  }
  const minimal = [{ id: 'A' }, { id: 'B', order: 1 }];
  const out = judgeTreeConflict(args('todo', minimal, minimal, minimal));
  assert.equal(out.status, 'unchanged');
  assert.deepEqual(out.merged[0], { id: 'A', parent: null, order: 0, deleted: false });
  const child = [node('P'), node('C', 'P', 3)];
  const nested = judgeTreeConflict(args('memory', child, child, child));
  assert.deepEqual(
    nested.merged.find(n => n.id === 'C'),
    { id: 'C', parent: 'P', order: 3, deleted: false },
  );
});

test('单侧修改：仅本机改 adoptLocal、仅对端改 adoptRemote，墓碑采纳后只留活节点', () => {
  const changed = [node('A'), node('B', null, 1), node('C', null, 2)];
  const localOut = judgeTreeConflict(args('todo', ab(), changed, ab()));
  assert.equal(localOut.status, 'adoptLocal');
  assert.deepEqual(mergedIds(localOut), ['A', 'B', 'C']);
  assert.deepEqual(localOut.diffMarks, []);
  const remoteOut = judgeTreeConflict(args('todo', ab(), ab(), changed));
  assert.equal(remoteOut.status, 'adoptRemote');
  assert.deepEqual(mergedIds(remoteOut), ['A', 'B', 'C']);
  const deleted = [node('A'), dead('B')];
  const tombOut = judgeTreeConflict(args('system', ab(), deleted, ab()));
  assert.equal(tombOut.status, 'adoptLocal');
  assert.deepEqual(mergedIds(tombOut), ['A']);
});

test('两侧结果相同返回 identical，墓碑与省略等价', () => {
  const changed = [node('A'), node('B', null, 1), node('C', null, 2)];
  const out = judgeTreeConflict(args('todo', ab(), changed, changed));
  assert.equal(out.status, 'identical');
  assert.deepEqual(mergedIds(out), ['A', 'B', 'C']);
  const tomb = [node('A'), dead('B')];
  const absent = [node('A')];
  const same = judgeTreeConflict(args('memory', ab(), tomb, absent));
  assert.equal(same.status, 'identical');
  assert.deepEqual(mergedIds(same), ['A']);
});

test('双方纯新增自动合并，子节点保留 parent/order', () => {
  const local = [node('A'), node('B', null, 1), node('C', null, 2)];
  const remote = [node('A'), node('B', null, 1), node('D', null, 2)];
  const out = judgeTreeConflict(args('todo', ab(), local, remote));
  assert.equal(out.status, 'autoMerged');
  assert.deepEqual(mergedIdsOrdered(out), ['A', 'B', 'C', 'D']);
  assert.deepEqual(out.diffMarks, []);
  assert.deepEqual(out.issues, []);
  const swapped = judgeTreeConflict(args('todo', ab(), remote, local));
  assert.deepEqual(swapped.merged, out.merged);
  const base = [node('R')];
  const l = [node('R'), node('C', 'R', 0)];
  const r = [node('R'), node('D', 'R', 0)];
  const nested = judgeTreeConflict(args('system', base, l, r));
  assert.equal(nested.status, 'autoMerged');
  const c = nested.merged.find(n => n.id === 'C');
  assert.equal(c.parent, 'R');
  assert.equal(c.deleted, false);
});

test('分叉修改返回 conflict 与 diffMarks（moved/localAdded/remoteAdded/reordered）', () => {
  const base = [node('A'), node('B', null, 1)];
  const local = [node('B', null, 0), node('A', null, 1), node('C', null, 2)];
  const remote = [node('A', 'B', 0), node('B', null, 1), node('D', null, 2)];
  const out = judgeTreeConflict(args('todo', base, local, remote));
  assert.equal(out.status, 'conflict');
  assert.equal(out.merged, null);
  assert.deepEqual(out.issues, []);
  assert.deepEqual(mark(out, 'A'), {
    id: 'A',
    local: { state: 'present', parent: null, order: 1 },
    remote: { state: 'present', parent: 'B', order: 0 },
    reason: 'moved',
  });
  assert.deepEqual(mark(out, 'C'), {
    id: 'C',
    local: { state: 'present', parent: null, order: 2 },
    remote: { state: 'unseen' },
    reason: 'localAdded',
  });
  assert.deepEqual(mark(out, 'D'), {
    id: 'D',
    local: { state: 'unseen' },
    remote: { state: 'present', parent: null, order: 2 },
    reason: 'remoteAdded',
  });
  const reordered = [node('B', null, 0), node('A', null, 1)];
  const added = [node('A'), node('B', null, 1), node('C', null, 2)];
  const reorderOut = judgeTreeConflict(args('memory', ab(), added, reordered));
  assert.equal(reorderOut.status, 'conflict');
  assert.equal(mark(reorderOut, 'B').reason, 'reordered');
  const tombConflict = judgeTreeConflict(
    args('system', [node('P')], [dead('P')], [node('P'), node('C', 'P', 0)]),
  );
  assert.equal(tombConflict.status, 'conflict');
  assert.equal(mark(tombConflict, 'P').reason, 'localDeleted');
  assert.deepEqual(mark(tombConflict, 'P').local, { state: 'deleted' });
});

test('结构问题映射为 camelCase issues', () => {
  const dup = judgeTreeConflict(args('todo', ab(), [node('A'), node('A', null, 1), node('B', null, 2)], ab()));
  assert.equal(dup.status, 'conflict');
  assert.ok(dup.issues.some(i => JSON.stringify(i) === JSON.stringify({ kind: 'duplicateNode', side: 'local', node: 'A' })));
  const badParent = judgeTreeConflict(
    args('todo', ab(), [node('A'), node('B', null, 1), node('C', 'ghost', 0)], ab()),
  );
  assert.ok(
    badParent.issues.some(
      i => i.kind === 'invalidParent' && i.side === 'local' && i.node === 'C' && i.parent === 'ghost',
    ),
  );
  const cycle = judgeTreeConflict(args('system', ab(), [node('A', 'B', 0), node('B', 'A', 0)], ab()));
  assert.ok(cycle.issues.some(i => i.kind === 'cycle' && i.side === 'local' && i.node === 'A'));
  const dupOrder = judgeTreeConflict(
    args('todo', ab(), [node('A'), node('B', null, 1), node('C', null, 1)], [node('A'), node('B', null, 1), node('D', null, 2)]),
  );
  assert.ok(
    dupOrder.issues.some(
      i => i.kind === 'duplicateOrder' && i.side === 'local' && i.parent === null && i.order === 1,
    ),
  );
});

test('非法输入在适配层抛错，不返回结果', () => {
  const invalid = [
    null,
    undefined,
    [],
    'todo',
    { base: [], local: [], remote: [] },
    { partition: 'other', base: [], local: [], remote: [] },
    { partition: 1, base: [], local: [], remote: [] },
    { partition: 'Todo', base: [], local: [], remote: [] },
    { partition: 'todo', local: [], remote: [] },
    { partition: 'todo', base: {}, local: [], remote: [] },
    { partition: 'todo', base: [], local: null, remote: [] },
    { partition: 'todo', base: [], local: [], remote: 'x' },
    { partition: 'todo', base: [], local: [], remote: [], extra: 1 },
    { partition: 'todo', base: [1], local: [], remote: [] },
    { partition: 'todo', base: [null], local: [], remote: [] },
    { partition: 'todo', base: [{ parent: null }], local: [], remote: [] },
    { partition: 'todo', base: [{ id: 1 }], local: [], remote: [] },
    { partition: 'todo', base: [{ id: 'A', parent: 1 }], local: [], remote: [] },
    { partition: 'todo', base: [{ id: 'A', order: '0' }], local: [], remote: [] },
    { partition: 'todo', base: [{ id: 'A', order: 1.5 }], local: [], remote: [] },
    { partition: 'todo', base: [{ id: 'A', deleted: 1 }], local: [], remote: [] },
    { partition: 'todo', base: [{ id: 'A', unknown: true }], local: [], remote: [] },
    { partition: 'todo', base: [], local: [{ id: 'A', parent: [] }], remote: [] },
  ];
  for (const input of invalid) {
    assert.throws(() => judgeTreeConflict(input), Error, `应拒绝非法输入：${JSON.stringify(input)}`);
  }
});

test('输出字段与 Rust 原始结果完全一致', () => {
  const input = args(
    'todo',
    [node('A'), node('B', null, 1)],
    [node('B', null, 0), node('A', null, 1), node('C', null, 2)],
    [node('A', 'B', 0), node('B', null, 1), node('D', null, 2)],
  );
  const raw = callRustDomain('judgeTreeConflict', input);
  const out = judgeTreeConflict(input);
  assert.deepEqual(out, raw);
  assert.deepEqual(Object.keys(out).sort(), ['diffMarks', 'issues', 'merged', 'partition', 'status']);
  assert.deepEqual(Object.keys(mark(out, 'A')).sort(), ['id', 'local', 'reason', 'remote']);
  assert.deepEqual(Object.keys(mark(out, 'A').local).sort(), ['order', 'parent', 'state']);
  assert.deepEqual(Object.keys(mark(out, 'C').remote), ['state']);
  const mergedOut = judgeTreeConflict(args('todo', ab(), ab(), ab()));
  assert.deepEqual(mergedOut, callRustDomain('judgeTreeConflict', args('todo', ab(), ab(), ab())));
  assert.deepEqual(Object.keys(mergedOut.merged[0]).sort(), ['deleted', 'id', 'order', 'parent']);
});
