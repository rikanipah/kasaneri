const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');
const core = require(process.env.KASANERI_CORE_PATH
  ? path.resolve(process.env.KASANERI_CORE_PATH)
  : path.join(__dirname, '../native', `kasaneri-core.${process.platform}-${process.arch}.node`));

function domain(op, args) {
  return JSON.parse(core.domainCallJson(op, JSON.stringify(args)));
}
function node(id, parent = null, order = 0, deleted = false) {
  return { id, parent, order, deleted };
}

test('planTreeExchange 原生入口保留 order 安全整数并拒绝越界', () => {
  const max = Number.MAX_SAFE_INTEGER;
  for (const order of [Number.MIN_SAFE_INTEGER, max]) {
    const out = domain('planTreeExchange', {
      base: {},
      local: { todo: [node('A', null, order)] },
      remote: {},
    });
    assert.equal(out.partitions[0].merged[0].order, order);
  }
  for (const order of [Number.MIN_SAFE_INTEGER - 1, max + 1]) {
    assert.throws(
      () => domain('planTreeExchange', { local: { todo: [node('A', null, order)] }, remote: {} }),
      /local\.todo\[0\]\.order/,
    );
  }
});

test('整树扩展入口校验入参并保持字段契约', () => {
  assert.throws(() => domain('planTreeExchange', { local: [], remote: {} }), /local 必须为对象/);
  assert.throws(() => domain('planTreeExchange', { local: { extra: [] }, remote: {} }), /未知字段/);
  assert.throws(() => domain('treeVersionId', { partition: 'review', nodes: [] }), /partition/);
  assert.throws(() => domain('planTreeSelection', { partition: 'todo', current: {}, selected: [] }), /current 必须为数组/);
  const version = domain('treeVersionId', { partition: 'todo', nodes: [node('A')] });
  assert.match(version, /^[0-9a-f]{64}$/);
  const selection = domain('planTreeSelection', {
    partition: 'todo',
    current: [],
    selected: [{ id: 'A', parent: 'ghost', order: 0, deleted: false, container: 'folder:unfiled', isContainer: false }],
  });
  assert.equal(selection.ok, false);
  assert.deepEqual(selection.writes, []);
  assert.equal(selection.issues[0].kind, 'invalidParent');
  const linkage = domain('planTreeDeleteLinkage', {
    deletedCards: ['C'],
    partitions: [{
      partition: 'system',
      base: [node('P')],
      local: [node('P'), node('C', null, 1)],
      remote: [node('P'), node('C', 'P', 0)],
    }],
    conflicts: [{ kind: 'schedule', nodeId: 'C' }],
  });
  assert.deepEqual(linkage.cancelledConflicts, [0]);
  assert.equal(linkage.partitions[0].beforeStatus, 'conflict');
  assert.equal(linkage.partitions[0].afterStatus, 'unchanged');
  assert.equal(linkage.partitions[0].disappeared, true);
});

test('planStructureSections 与结构冲突分区计数口径一致', () => {
  const items = [
    { partition: 'memory' },
    { section: 'system' },
    { partition: null, section: 'memory' },
    { partition: 'unknown', section: 'system' },
    { partition: 1, section: 'memory' },
    {},
  ];
  const sections = domain('planStructureSections', { items }).sections;
  assert.deepEqual(sections, ['memory', 'system', 'memory', 'todo', 'todo', 'todo']);
  const count = domain('countSyncStructureConflicts', {
    items: items.map((item, index) => ({ kind: 'structure', nodeId: `n${index}`, ...item })),
  });
  assert.equal(count, new Set(sections).size);
});
