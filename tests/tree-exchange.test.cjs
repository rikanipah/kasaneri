const { test } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const mod = { exports: {} };
const result = buildSync({
  stdin: {
    contents: `
 export {
   judgeTreeConflict, planTreeExchange, treeVersionId, planTreeSelection,
   planTreeDeleteLinkage, planStructureSections,
 } from './src/sync/conflicts/tree-judge';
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
const {
  judgeTreeConflict,
  planTreeExchange,
  treeVersionId,
  planTreeSelection,
  planTreeDeleteLinkage,
  planStructureSections,
} = mod.exports;

const node = (id, parent = null, order = 0, deleted = false) => ({ id, parent, order, deleted });
const card = (id, parent, order, container) => ({ id, parent, order, deleted: false, container, isContainer: false, kind: 'topic', title: id });
const folder = (id, parent, order, title = id) => ({ id, parent, order, deleted: false, container: null, isContainer: true, kind: 'folder', title });

test('整树交换计划覆盖三分区并给出动作与版本标识', () => {
  const ab = [node('A'), node('B', null, 1)];
  const local = {
    todo: [...ab, node('C', null, 2)],
    system: [node('B', null, 0), node('A', null, 1)],
    memory: ab,
  };
  const remote = {
    todo: ab,
    system: [node('A'), node('B', null, 1), node('C', null, 2)],
    memory: ab,
  };
  const out = planTreeExchange({ base: { todo: ab, system: ab, memory: ab }, local, remote });
  assert.deepEqual(out.partitions.map(p => p.partition), ['todo', 'system', 'memory']);
  assert.equal(out.partitions[0].status, 'adoptLocal');
  assert.equal(out.partitions[0].exchange, 'keepLocal');
  assert.equal(out.partitions[0].localVersion, treeVersionId('todo', local.todo));
  assert.equal(out.partitions[0].mergedVersion, out.partitions[0].localVersion);
  assert.equal(out.partitions[1].status, 'conflict');
  assert.equal(out.partitions[1].exchange, 'conflict');
  assert.equal(out.partitions[1].merged, null);
  assert.ok(out.partitions[1].diffMarks.length > 0);
  assert.equal(out.partitions[2].status, 'unchanged');
  assert.equal(out.partitions[2].exchange, 'none');
  assert.deepEqual(out.conflicts, ['system']);
  // 缺省 base 视为空树，缺省分区视为空树。
  const onlyLocal = planTreeExchange({ local: { todo: [node('A')] }, remote: {} });
  assert.equal(onlyLocal.partitions[0].status, 'adoptLocal');
  assert.equal(onlyLocal.partitions[1].status, 'unchanged');
});

test('treeVersionId 与输入顺序无关且区分分区与字段', () => {
  const a = treeVersionId('todo', [node('A'), node('B', null, 1)]);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.equal(a, treeVersionId('todo', [node('B', null, 1), node('A')]));
  assert.notEqual(a, treeVersionId('system', [node('A'), node('B', null, 1)]));
  assert.notEqual(a, treeVersionId('todo', [node('A'), node('B', null, 1, true)]));
});

test('整树选择写入计划按容器、恢复、移动、删除输出确定性序列', () => {
  const current = [
    folder('F1', null, 0),
    card('A', 'F1', 0, 'F1'),
    card('B', 'F1', 2, 'F1'),
    card('GONE', 'F1', 3, 'F1'),
  ];
  const selected = [
    folder('F1', null, 0),
    folder('F3', 'F1', 0),
    card('A', 'F3', 0, 'F1'),
    card('B', 'F1', 1, 'F1'),
    card('R', 'F1', 2, 'F1'),
    node('GONE', 'F1', 3, true),
  ];
  const out = planTreeSelection({ partition: 'todo', current, selected });
  assert.equal(out.ok, true);
  assert.equal(out.changed, true);
  assert.deepEqual(
    out.writes.map(w => `${w.type}:${w.id}`),
    ['container:F3', 'restoreCard:R', 'placeCard:B', 'placeCard:A', 'deleteCard:GONE'],
  );
  assert.equal(out.writes[0].title, 'F3');
  assert.equal(out.writes[1].container, 'F1');
  assert.deepEqual(out.deletedCards, ['GONE']);
  assert.deepEqual(out.removedCards, []);
  // 当前与所选一致时无写入。
  const same = planTreeSelection({ partition: 'todo', current: selected.filter(n => !n.deleted), selected: selected.filter(n => !n.deleted) });
  assert.equal(same.changed, false);
  assert.deepEqual(same.writes, []);
  // 体系/记忆分区移出不是卡片删除；待办分区缺失才是删除。
  const removed = planTreeSelection({
    partition: 'system',
    current: [folder('S', null, 0), card('A', 'S', 0, 'S')],
    selected: [folder('S', null, 0)],
  });
  assert.deepEqual(removed.writes.map(w => w.type), ['removeCard']);
  assert.deepEqual(removed.deletedCards, []);
  assert.deepEqual(removed.removedCards, ['A']);
  const deleted = planTreeSelection({
    partition: 'todo',
    current: [folder('F', null, 0), card('A', 'F', 0, 'F')],
    selected: [folder('F', null, 0)],
  });
  assert.deepEqual(deleted.writes.map(w => w.type), ['deleteCard']);
  assert.deepEqual(deleted.deletedCards, ['A']);
  // 所选树非法时不输出写入。
  const invalid = planTreeSelection({ partition: 'todo', current: [], selected: [{ id: 'A', parent: 'ghost' }] });
  assert.equal(invalid.ok, false);
  assert.deepEqual(invalid.writes, []);
});

test('删除裁决联动只在冲突消失时标记 disappeared 并取消内容/排程冲突', () => {
  const out = planTreeDeleteLinkage({
    deletedCards: ['C'],
    partitions: [
      {
        partition: 'system',
        base: [node('P')],
        local: [node('P', null, 0, true)],
        remote: [node('P'), node('C', 'P', 0)],
      },
      {
        partition: 'memory',
        base: [node('A'), node('B', null, 1)],
        local: [node('A'), node('B', null, 1), node('C', null, 2), node('D', null, 3)],
        remote: [node('B', null, 0), node('A', null, 1)],
      },
    ],
    conflicts: [
      { kind: 'content', nodeId: 'C' },
      { kind: 'schedule', nodeId: 'C' },
      { kind: 'content', nodeId: 'P' },
      { kind: 'structure', nodeId: 'C' },
    ],
  });
  assert.equal(out.partitions[0].beforeStatus, 'conflict');
  assert.equal(out.partitions[0].afterStatus, 'adoptLocal');
  assert.equal(out.partitions[0].disappeared, true);
  assert.equal(out.partitions[1].disappeared, false);
  assert.equal(out.partitions[1].afterStatus, 'conflict');
  assert.deepEqual(out.cancelledConflicts, [0, 1]);
});

test('结构分区归类由共享 Rust 单批判定', () => {
  assert.deepEqual(
    planStructureSections([
      { partition: 'memory' },
      { section: 'system' },
      { partition: null, section: 'memory' },
      { partition: 'unknown', section: 'system' },
      {},
    ]),
    ['memory', 'system', 'memory', 'todo', 'todo'],
  );
  // 原判定入口仍保持薄适配语义。
  assert.equal(judgeTreeConflict({ partition: 'todo', base: [], local: [{ id: 'A' }], remote: [] }).status, 'adoptLocal');
});
