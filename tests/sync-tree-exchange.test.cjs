// 分区整树同步：三分区收集、双向自动合并、冲突持久化与选择落盘。
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  openLibraryV48,
  collectTrees,
  exchangeTrees,
  listTreeConflicts,
  resolveTreeConflict,
} = require('../dist/storage-test.cjs');

async function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'kasaneri-tree-sync-'));
  const opened = [];
  t.after(() => {
    for (const repo of opened) {
      try { repo.close(); } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  });
  const open = async name => {
    const repo = (await openLibraryV48(join(root, name), join(root, `${name}-bak`), Date.now())).repository;
    opened.push(repo);
    return repo;
  };
  return { a: await open('a'), b: await open('b') };
}

test('三分区整树交换：双方独立新增自动合并到一致树', async t => {
  const { a, b } = await setup(t);
  const fa = a.create({ kind: 'folder', title: 'A 夹' }).node;
  const fb = b.create({ kind: 'folder', title: 'B 夹' }).node;
  const ra = exchangeTrees(a, 'peer-b', collectTrees(b));
  assert.ok(ra.applied > 0);
  exchangeTrees(b, 'peer-a', collectTrees(a));
  const ta = collectTrees(a);
  const tb = collectTrees(b);
  assert.deepEqual(ta, tb);
  const ids = list => list.filter(n => !n.deleted).map(n => n.id).sort();
  assert.ok(ids(ta.todo).includes(fa.id) && ids(ta.todo).includes(fb.id));
  assert.deepEqual(ta.memory, tb.memory);
  assert.deepEqual(ta.system, tb.system);
});

test('三分区整树交换：同一卡片移入不同容器判定冲突，选择本机/对端可落盘并清除冲突', async t => {
  const { a, b } = await setup(t);
  const f1 = a.create({ kind: 'folder', title: '夹一' }).node;
  const f2 = a.create({ kind: 'folder', title: '夹二' }).node;
  const f3 = a.create({ kind: 'folder', title: '夹三' }).node;
  const card = a.create({ kind: 'material', title: '卡', content: '题', answer: '答', parentId: f1.id }).node;
  // 先建立共同基线：两端具备同一组节点与父子位置。
  b.importData(
    [f1, f2, f3, card].map(node => ({
      id: node.id,
      parentId: node.parentId,
      sourceId: node.sourceId ?? null,
      kind: node.kind,
      title: node.title,
      content: node.content ?? '',
      answer: node.answer ?? '',
      anchor: null,
      position: node.position,
    })),
    'tree-test',
  );
  exchangeTrees(a, 'peer-b', collectTrees(b));
  exchangeTrees(b, 'peer-a', collectTrees(a));
  assert.deepEqual(collectTrees(a), collectTrees(b));
  a.move(card.id, f2.id);
  b.move(card.id, f3.id);
  const result = exchangeTrees(a, 'peer-b', collectTrees(b));
  const conflicts = listTreeConflicts(a);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].partition, 'todo');
  assert.ok(result.conflicts.length === 1);
  const resolved = resolveTreeConflict(a, 'peer-b', 'todo', 'remote');
  assert.equal(listTreeConflicts(a).length, 0);
  const tree = collectTrees(a).todo.find(n => n.id === card.id);
  const remoteTree = collectTrees(b).todo.find(n => n.id === card.id);
  assert.equal(tree.parent, remoteTree.parent);
  assert.ok(resolved.applied >= 0);
});
