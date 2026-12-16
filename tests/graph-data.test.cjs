const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { test } = require('node:test');
const { Worker } = require('node:worker_threads');

async function startWorker(libraryDir) {
  const worker = new Worker(resolve(__dirname, '../dist/worker.cjs'), { workerData: { libraryDir } });
  const [started] = await once(worker, 'message');
  assert.equal(started.ready, true, started.fatal);
  let seq = 0;
  const pending = new Map();
  worker.on('message', (msg) => {
    const req = pending.get(msg.id);
    if (!req) return;
    pending.delete(msg.id);
    if (msg.error) req.reject(new Error(msg.error));
    else req.resolve(msg.result);
  });
  return {
    worker,
    call: (action, payload) => new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { resolve: res, reject: rej });
      worker.postMessage({ id, action, payload });
    }),
  };
}

test('体系区提取卡图谱：只返回提取卡、支持体系目录子树筛选、局部跳数 BFS 与体系嵌套、关联两类边', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'kasaneri-graph-'));
  const { worker, call } = await startWorker(dir);
  t.after(async () => {
    await worker.terminate();
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  });

  const idOf = (x) => (typeof x === 'string' ? x : (x?.id ?? x?.node?.id ?? x?.container?.id));
  const folder = idOf(await call('create', { parentId: null, kind: 'folder', title: '根目录' }));
  const topic = idOf(await call('create', { parentId: folder, kind: 'topic', title: '主题卡不应入图' }));
  const m1 = idOf(await call('create', { parentId: topic, kind: 'material', title: '提取A' }));
  const m2 = idOf(await call('create', { parentId: m1, kind: 'material', title: '提取B' }));
  const m3 = idOf(await call('create', { parentId: topic, kind: 'material', title: '提取C' }));
  const m4 = idOf(await call('create', { parentId: topic, kind: 'material', title: '提取D孤立' }));
  const cloze = idOf(await call('create', { parentId: m1, kind: 'cloze', title: '检测卡不应入图', content: 'q', answer: 'a' }));

  const sysA = idOf(await call('zoneCreateContainer', { zone: 'system', title: '体系甲', parentId: null }));
  const sysB = idOf(await call('zoneCreateContainer', { zone: 'system', title: '体系乙', parentId: null }));
  await call('zoneMoveCards', { zone: 'system', cardIds: [m1, m2, m3], containerId: sysA });
  await call('zoneMoveCards', { zone: 'system', cardIds: [m4], containerId: sysB });
  await call('addRelatedCard', { id: m2, targetId: m3 });

  // 待办树中 m1 是 m2 的父卡，体系树中仍为同级，不产生连线或局部邻居。
  const independent = await call('graphData', { scope: 'global' });
  assert.deepEqual(independent.edges.map(e => e.kind), ['related']);
  assert.equal(independent.nodes.find(n => n.id === m1).degree, 0);
  const isolated = await call('graphData', { scope: 'local', centerId: m1, depth: 3 });
  assert.deepEqual(isolated.nodes.map(n => n.id), [m1]);
  const reverse = await call('graphData', { scope: 'local', centerId: m2, depth: 1 });
  assert.deepEqual(new Set(reverse.nodes.map(n => n.id)), new Set([m2, m3]));
  await call('zoneMoveCards', { zone: 'system', cardIds: [m2], containerId: m1 });

  // 1. 全局图谱：只含 4 张提取卡，不含主题卡与检测卡
  const globalData = await call('graphData', { scope: 'global' });
  const ids = new Set(globalData.nodes.map((n) => n.id));
  assert.equal(ids.has(topic), false);
  assert.equal(ids.has(cloze), false);
  assert.equal(ids.has(m1) && ids.has(m2) && ids.has(m3) && ids.has(m4), true);
  assert.ok(globalData.edges.some((e) => e.source === m1 && e.target === m2 && e.kind === 'nested'));
  assert.ok(globalData.edges.some((e) => ((e.source === m2 && e.target === m3) || (e.source === m3 && e.target === m2)) && e.kind === 'related'));
  const packed = await call('graphData', { scope: 'global', packed: true });
  assert.deepEqual([...packed.packedEdges.kind], [0, 1]);

  // 2. 体系目录筛选：只看体系乙 -> 只有提取D
  const folderData = await call('graphData', { scope: 'global', folderId: sysB });
  assert.deepEqual(folderData.nodes.map((n) => n.id), [m4]);
  assert.equal(folderData.edges.length, 0);

  // 3. 局部图谱：以 m1 为中心 1 跳 -> m1, m2；2 跳 -> m1, m2, m3（不含 m4）
  const local1 = await call('graphData', { scope: 'local', centerId: m1, depth: 1 });
  assert.deepEqual(new Set(local1.nodes.map((n) => n.id)), new Set([m1, m2]));
  const local2 = await call('graphData', { scope: 'local', centerId: m1, depth: 2 });
  assert.deepEqual(new Set(local2.nodes.map((n) => n.id)), new Set([m1, m2, m3]));

  // 4. 卡片不重名：新建与重命名遇重名自动顺延 (2)(3)……
  const dupCreate = await call('create', { parentId: topic, kind: 'material', title: '提取A' });
  assert.equal(dupCreate.node.title, '提取A(2)');
  await call('rename', { id: m2, title: '提取A' });
  assert.equal((await call('get', { id: m2 })).title, '提取A(3)');
  // 重命名为自身原名保持不变
  await call('rename', { id: m1, title: '提取A' });
  assert.equal((await call('get', { id: m1 })).title, '提取A');
});
