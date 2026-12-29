const assert = require('node:assert/strict');
const { test } = require('node:test');
const { writeDirectoryMove } = require('../dist/storage-test.cjs');

const nameUndo = { beforeTitle: '目录', afterTitle: '目录(2)' };
const expectedParentId = 'dest';
function fixture() {
  const parents = new Map();
  const restores = [];
  const repo = {
    transaction: run => run(),
    directory: { listActiveCardHoldState: () => ({ cardIds: [], holdIds: new Set() }) },
    path: () => [],
    getNode: id => ({ id, kind: 'folder', parentId: parents.get(id) ?? null }),
    move(id, parentId, restore) {
      parents.set(id, parentId);
      if (restore) restores.push({ id, restore });
      else if (id === 'a') return nameUndo;
    },
  };
  return { run: (action, payload) => writeDirectoryMove(repo, action, payload), restores };
}

test('单移仅在自动改名时附带名称，旧撤销请求不增加字段', () => {
  const { run, restores } = fixture();
  for (const id of ['a', 'b']) {
    const result = run('move', { id, parentId: expectedParentId });
    const extra = id === 'a' ? { nameUndo } : {};
    assert.deepEqual(result, { affectedParents: [null, expectedParentId], ...extra });
    run('restoreMove', { id, parentId: null, expectedParentId, ...extra });
    assert.deepEqual(restores.pop(), { id, restore: { expectedParentId, ...extra } });
  }
});

test('批移逐项保留自动改名，未改名项按旧格式撤销', () => {
  const { run, restores } = fixture();
  const result = run('moveCards', { ids: ['b', 'a'], parentId: expectedParentId, includeFolders: true });
  assert.deepEqual(result.moved, [{ id: 'b', parentId: null }, { id: 'a', parentId: null, nameUndo }]);
  run('restoreMovedCards', { previous: result.moved, expectedParentId });
  assert.deepEqual(restores, [
    { id: 'b', restore: { expectedParentId } },
    { id: 'a', restore: { expectedParentId, nameUndo } },
  ]);
});

test('单移和批移均在写入前拒绝无效名称快照', () => {
  const { run, restores } = fixture();
  run('move', { id: 'a', parentId: expectedParentId });
  for (const invalid of [null, [], {}, { ...nameUndo, beforeTitle: ' ' }, { ...nameUndo, afterTitle: 2 },
    { ...nameUndo, afterTitle: nameUndo.beforeTitle }]) {
    const row = { id: 'a', parentId: null, nameUndo: invalid };
    assert.throws(() => run('restoreMove', { ...row, expectedParentId }));
    assert.throws(() => run('restoreMovedCards', { previous: [{ id: 'b', parentId: null }, row], expectedParentId }));
  }
  assert.deepEqual(restores, []);
});
