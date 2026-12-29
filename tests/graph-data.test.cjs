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

  // 4. 卡片允许同名：新建和重命名不影响原有身份与关联
  const dupCreate = await call('create', { parentId: topic, kind: 'material', title: '提取A' });
  assert.equal(dupCreate.node.title, '提取A');
  assert.equal(new Set([m1, m2, dupCreate.node.id]).size, 3);
  await call('rename', { id: m2, title: '提取A' });
  assert.equal((await call('get', { id: m2 })).title, '提取A');
  const sameNameGraph = await call('graphData', { scope: 'local', centerId: m1, depth: 1 });
  assert.deepEqual(new Set(sameNameGraph.nodes.map(n => n.id)), new Set([m1, m2]));
  // 重命名为自身原名保持不变
  await call('rename', { id: m1, title: '提取A' });
  assert.equal((await call('get', { id: m1 })).title, '提取A');
});

test('局部图谱跨批次保持体系遍历顺序、关联方向和度数，查询次数按批增长', (t) => {
  for (const indexed of [false, true]) checkLocalOrder(t, indexed);
});

function checkLocalOrder(t, indexed) {
  const { DatabaseSync } = require('node:sqlite');
  const { queryGraphData } = require('../dist/storage-test.cjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY, title TEXT, deleted_at INTEGER, kind TEXT);
    CREATE TABLE system_folders(id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, deleted_at INTEGER, position INTEGER);
    CREATE TABLE system_cards(node_id TEXT PRIMARY KEY, folder_id TEXT, parent_card_id TEXT);
    CREATE INDEX system_cards_parent_card ON system_cards(parent_card_id);
    CREATE TABLE card_relations(parent_id TEXT, child_id TEXT, kind TEXT, PRIMARY KEY(parent_id,child_id,kind)) WITHOUT ROWID;
    CREATE INDEX card_relations_child ON card_relations(child_id,kind,parent_id);
    INSERT INTO nodes VALUES ('root','Root',NULL,'material'),('leaf','Leaf',NULL,'material'),('gone','Trash',1,'material');
    INSERT INTO system_cards VALUES ('root','f',NULL),('leaf','f','k001'),('gone','f','root');
    INSERT INTO card_relations VALUES ('root','k001','related'),('k001','root','related'),
      ('k001','root','sibling'),('root','gone','related');
  `);
  const children = Array.from({ length: 260 }, (_, i) => 'k' + String(260 - i).padStart(3, '0'));
  const add = db.prepare("INSERT INTO nodes(id,title,deleted_at,kind) VALUES (?,?,NULL,'material')");
  const link = db.prepare("INSERT INTO system_cards VALUES (?,'f','root')");
  // 索引与统计信息均可能改变体系子卡的驱动表，让建卡顺序和移入顺序相反。
  if (indexed) db.exec(`
    ALTER TABLE nodes ADD COLUMN push_ready INTEGER DEFAULT 0;
    ALTER TABLE nodes ADD COLUMN folder_id TEXT DEFAULT 'f';
    CREATE INDEX nodes_push_ready ON nodes(kind,deleted_at,push_ready,folder_id);
  `);
  for (const id of indexed ? [...children].reverse() : children) add.run(id, id);
  for (const id of children) link.run(id);
  for (const analyzed of [false, true]) {
    if (analyzed) db.exec('PRAGMA query_only=OFF; ANALYZE');
    db.exec('PRAGMA query_only=ON');
    let calls = 0;
    const reader = {
      query(sql) {
        const stmt = db.prepare(sql);
        return Object.fromEntries(['all', 'get', 'iterate'].map(method => [method, (...args) => {
          calls++;
          return stmt[method](...args);
        }]));
      },
    };
    const result = queryGraphData(reader, { scope: 'local', centerId: 'root', depth: 2 });
    assert.ok(calls <= 20, String(calls));
    const ordered = db.prepare(`
      SELECT sc.node_id AS id FROM system_cards sc JOIN nodes n ON n.id = sc.node_id
      WHERE sc.parent_card_id = ? AND n.deleted_at IS NULL AND n.kind = 'material'
    `).all('root').map(row => row.id);
    if (!indexed) assert.deepEqual(ordered, children);
    assert.deepEqual(new Set(ordered), new Set(children));
    const ids = ['root', ...ordered, 'leaf'];
    assert.deepEqual(result.nodes.map(n => n.id), ids);
    assert.deepEqual(result.nodes.map(n => n.degree), [261, ...ordered.map(id => id === 'k001' ? 3 : 1), 1]);
    // 双向边与同级边只留旧查询首先遇到的一条，统计信息会影响 SQLite 的遍历方向。
    const json = JSON.stringify(ids);
    const first = db.prepare(`
      SELECT parent_id AS source, child_id AS target FROM card_relations
      WHERE kind IN ('related','sibling') AND parent_id IN (SELECT value FROM json_each(?))
        AND child_id IN (SELECT value FROM json_each(?))
    `).get(json, json);
    assert.deepEqual(result.edges, [
      ...ordered.map(target => ({ source: 'root', target, kind: 'nested' })),
      { source: 'k001', target: 'leaf', kind: 'nested' },
      { ...first, kind: 'related' },
    ]);
  }
}


test('全局图谱在正负、偏移和稀疏行号下保持节点、嵌套边、关联方向和打包顺序', t => {
  const { DatabaseSync } = require('node:sqlite');
  const { queryGraphData } = require('../dist/storage-test.cjs');
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE nodes(id TEXT PRIMARY KEY, title TEXT, deleted_at INTEGER, kind TEXT);
    CREATE TABLE system_folders(id TEXT PRIMARY KEY, parent_id TEXT, title TEXT, deleted_at INTEGER, position INTEGER);
    CREATE TABLE system_cards(node_id TEXT PRIMARY KEY, folder_id TEXT, parent_card_id TEXT);
    CREATE TABLE card_relations(parent_id TEXT, child_id TEXT, kind TEXT);
    INSERT INTO system_folders VALUES ('f',NULL,'F',NULL,1),('g',NULL,'G',NULL,2);
    INSERT INTO system_cards VALUES ('a','f',NULL),('b','f','a'),('c','f','b'),('d','g','c'),('e','f','d');
    INSERT INTO card_relations VALUES ('b','a','related'),('a','b','sibling'),('c','d','related');
  `);
  const reader = { query: sql => db.prepare(sql) };
  const insert = db.prepare("INSERT INTO nodes(rowid,id,title,deleted_at,kind) VALUES (?,?,?,NULL,'material')");
  function graphs(rowids) {
    db.exec('PRAGMA query_only=OFF; DELETE FROM nodes');
    rowids.forEach((rid, index) => insert.run(rid, 'abcde'[index], 'abcde'[index]));
    db.exec('PRAGMA query_only=ON');
    return [
      queryGraphData(reader, { centerId: 'b' }),
      queryGraphData(reader, { folderId: 'f', packed: true }),
      queryGraphData(reader, { folderId: 'missing' }),
    ];
  }
  const expected = graphs([1, 2, 3, 4, 5]);
  assert.equal(expected[0].edges.filter(edge => edge.kind === 'nested').length, 4);
  assert.equal(expected[1].packedEdges.src.length, 3);
  assert.equal(expected[2].nodes.length, 0);
  for (const ids of [
    [-2, -1, 0, 1, 2],
    [16000000, 16000001, 16000002, 16000003, 16000004],
    [1, 2, 5000, 6000, 16000000],
    [-90000000, 0, 1, 2, 90000000],
  ]) assert.deepEqual(graphs(ids), expected);
});
