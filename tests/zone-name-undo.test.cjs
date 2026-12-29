const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const { createZoneTreeAdapter, DatabaseClient } = require('../dist/storage-test.cjs');

test('batch undo associates automatic names by id and omits nameUndo for ordinary moves', async () => {
  const items = ['a', 'b'].map(id => ({ id, kind: 'folder', parentId: 'source' }));
  const pair = { beforeTitle: '目录', afterTitle: '目录 (2)' };
  const moves = [];
  let undo;
  const adapter = createZoneTreeAdapter('system', {
    async request(action, body) {
      if (action === 'zoneBranches') return [{ items }];
      assert.equal(action, 'zoneMoveContainer');
      moves.push(body);
      if (body.id === 'a' && body.parentId === 'target') return pair;
    },
    recordUndo(entry) { undo = entry; },
    async changed() {},
  });
  await adapter.move(items, 'target', 'peer', true);
  await undo.run(() => {});
  assert.deepEqual(moves.map(m => m.id), ['b', 'a', 'b', 'a']);
  assert.equal('nameUndo' in moves[2], false);
  assert.deepEqual(moves[3], { zone: 'system', id: 'a', parentId: 'source', peerId: 'b', after: false, nameUndo: pair });
});

test('worker validates nameUndo and restores the original title with placement preserved', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-zone-undo-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const worker = new Worker(join(__dirname, '../dist/worker.cjs'), { workerData: { libraryDir: join(root, 'library') } });
  const client = new DatabaseClient(worker, () => {});
  try {
    await client.ready;
    const request = (action, body) => client.request(action, { zone: 'review', ...body });
    const create = (title, parentId) => request('zoneCreateContainer', { title, parentId });
    const source = await create('来源');
    const target = await create('目标');
    const peerId = await create('邻居', source);
    const id = await create('牌组', source);
    await create('牌组', target);
    const move = body => request('zoneMoveContainer', { id, ...body });
    const pair = await move({ parentId: target });
    assert.equal(pair.beforeTitle, '牌组');
    assert.notEqual(pair.afterTitle, pair.beforeTitle);
    for (const nameUndo of [null, {}, { ...pair, afterTitle: 1 }, { ...pair, beforeTitle: ' ' }, { ...pair, extra: 1 }]) {
      await assert.rejects(move({ parentId: source, nameUndo }));
    }
    await move({ parentId: source, peerId, after: false, nameUndo: pair });
    const { items } = await request('zoneChildren', { parentId: source });
    assert.deepEqual(items.map(item => item.id), [id, peerId]);
    assert.equal(items[0].title, '牌组');
    assert.equal(await move({ parentId: source, peerId, after: true }), undefined);
  } finally {
    await client.close();
  }
});
