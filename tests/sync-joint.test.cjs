/** 真实双端同步的评分重放、附件中断、内容冲突、资源回收与跨库隔离。 */
'use strict';
const assert = require('node:assert/strict');
const { randomUUID, createHash } = require('node:crypto');
const fs = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { pair, localOnly, until, save, isolatedRoot } = require('./sync-joint-fixture.cjs');
function facts(peer) {
  const { libraryDir } = peer.paths(peer.current());
  const db = new DatabaseSync(join(libraryDir, 'history.sqlite'), { readOnly: true });
  try {
    return db
      .prepare(
        'SELECT event_id,node_id,rating,reviewed_at,algorithm_version,before_state,after_state,undone_at FROM review_log ORDER BY event_id',
      )
      .all();
  } finally {
    db.close();
  }
}

function states(peer, entry = peer.current()) {
  const { libraryDir } = peer.paths(entry);
  const db = new DatabaseSync(join(libraryDir, 'library.sqlite'), { readOnly: true });
  try {
    return db.prepare('SELECT node_id,state,stage,due_at,reps,lapses,enabled FROM review_cards ORDER BY node_id').all();
  } finally {
    db.close();
  }
}

async function settle(a, b) {
  for (const peer of [a, b, a, b]) {
    const result = await peer.now();
    assert.equal(result.status.okPeers, 1, JSON.stringify(result.status.peers));
  }
}

const { test } = require('node:test');
const run = (name, n, fn) =>
  test(name, { timeout: 90000 }, async t => {
    localOnly(t.mock);
    const p = await pair(n);
    try {
      await fn(t, p);
    } finally {
      await p.close();
    }
  });

run('复习批次提交后回执丢失，重启重放不重复，撤销后双端排程和历史一致', 64, async (t, { a, b }) => {
  const count = 64;
  await settle(a, b);
  const initial = new Map(states(a).map(row => [row.node_id, row]));
  await b.stop();
  let s = await a.request('reviewStart', { mode: 'cards' });
  const seen = new Set(),
    begin = performance.now();
  let token;
  for (let i = 0; i < count; i++) {
    assert.ok(s.item, '未取得第 ' + i + ' 张');
    assert.ok(!seen.has(s.item.id));
    seen.add(s.item.id);
    token = s.item.token;
    s = await a.request('reviewGrade', { sessionId: s.sessionId, token, revision: s.item.revision, rating: 3 });
  }
  assert.equal(facts(a).length, count);
  const committed = performance.now();
  let lost = 0,
    retried = 0;
  const committedBatches = new Map();
  const batchKey = ops => createHash('sha256').update(JSON.stringify(ops)).digest('hex');
  b.hook.after = (action, payload) => {
    if (action === 'syncApplyOps' && payload.ops.length) {
      committedBatches.set(batchKey(payload.ops), payload);
      lost++;
      throw Error('合成测试：数据库已提交，回执未送达');
    }
  };
  await b.start();
  await b.now().catch(() => {});
  await until(
    () => lost,
    n => n > 0,
    '未覆盖回执丢失',
  );
  assert.equal(facts(b).length, count);
  await b.stop();
  delete b.hook.after;
  await b.start();
  for (const payload of committedBatches.values()) {
    const { deviceId, indexId, seq } = payload.cursor;
    assert.equal(await b.request('syncOpCursor', { deviceId, indexId }), seq, '回执丢失后游标必须随评分落盘');
    const replay = await b.request('syncApplyOps', payload);
    assert.equal(replay.applied, 0);
    assert.equal(replay.savedSeq, seq);
    retried += payload.ops.length;
  }
  assert.ok(retried >= count, '未确认同一批次重放');
  b.hook.after = (action, payload) => {
    if (action === 'syncApplyOps' && committedBatches.has(batchKey(payload.ops))) retried += payload.ops.length;
  };
  const beforeResume = retried;
  await settle(a, b);
  delete b.hook.after;
  assert.equal(retried, beforeResume, '自动续传不应重发已提交页');
  const replayed = performance.now();
  assert.deepEqual(facts(b), facts(a));
  assert.deepEqual(states(b), states(a));
  assert.equal(new Set(facts(b).map(r => r.event_id)).size, count);
  const undo = await a.request('reviewUndo', { eventId: token, sessionId: s.sessionId });
  assert.ok(undo?.item);
  await settle(a, b);
  assert.deepEqual(facts(b), facts(a));
  assert.deepEqual(states(b), states(a));
  const reverted = facts(b).filter(r => r.undone_at !== null);
  assert.equal(reverted.length, 1);
  assert.equal(reverted[0].event_id, token);
  const restored = states(b).find(row => row.node_id === reverted[0].node_id);
  assert.deepEqual(restored, initial.get(reverted[0].node_id));
  assert.equal(facts(b).length, count);
  t.diagnostic(
    JSON.stringify({
      count,
      lost,
      retried,
      gradeMs: Math.round(committed - begin),
      replayMs: Math.round(replayed - committed),
      undoMs: Math.round(performance.now() - replayed),
      rssMiB: Math.round(process.memoryUsage.rss() / 1048576),
    }),
  );
});

run('附件中途失败不发布半张卡，重启后只取未完成部分且异库可独立收敛', 0, async (t, { a, b, root }) => {
  const normal = a.current(),
    second = await a.create('Secondary'),
    other = await a.grant(second, b, 'Mirror2');
  const marker = '独立后台 ' + randomUUID();
  const expected = createHash('shake256', { outputLength: 524361 }).update('合成附件').digest();
  const path = join(root, 'audio.mp3');
  fs.writeFileSync(path, expected);
  const asset = await a.request('importAsset', { path });
  const offsets = [];
  let blocked = true;
  // 切库后原库仍能在后台发送分片，故障注入须覆盖两条读取路径。
  a.hook.backgroundBefore = (action, payload, entry) => {
    if (entry.id === normal.id && action === 'syncContentAssetRead') return a.hook.before(action, payload);
  };
  a.hook.before = (action, payload) => {
    if (action === 'syncContentAssetRead' && payload.id === asset.id) {
      offsets.push(payload.offset);
      if (blocked && payload.offset >= 262144) throw Error('合成测试：后续分片暂不可用');
    }
  };
  const original = (await b.get()).content;
  const content = '版本更新\n![[asset:' + asset.id + '|400]]';
  await save(a, content);
  await b.now().catch(() => {});
  await until(
    () => offsets,
    n => n.includes(262144),
    '没有请求第二分片',
  );
  assert.equal(await b.request('asset', { id: asset.id }), undefined);
  assert.equal((await b.get()).content, original);
  const first = b.current();
  await b.stop();
  await b.start(other);
  await b.now();
  await until(
    () => b.get(),
    node => node?.title === 'alpha-正文',
    '异库初次对齐',
  );
  await b.request('rename', { id: '20', title: marker });
  await b.manage('rescan', other);
  await a.manage('rescan', second);
  await until(
    async () => (await a.status()).libraries.find(l => l.libraryId === second.id),
    row => row?.phase === 'complete',
    '异库收敛',
  );
  await a.stop();
  await a.start(second);
  await until(
    () => a.get(),
    node => node?.title === marker,
    '异库版本',
  );
  assert.equal(await a.request('asset', { id: asset.id }), undefined);
  await a.stop();
  await a.start(normal);
  await b.stop();
  const partial = join(b.paths(first).libraryDir, 'assets', '.sync-' + asset.id + '.partial');
  assert.equal(fs.statSync(partial).size, 262144);
  const before = offsets.length;
  blocked = false;
  await b.start(first);
  await settle(a, b);
  const current = await b.request('asset', { id: asset.id });
  assert.ok(current);
  const saved = fs.readFileSync(join(b.paths(first).libraryDir, 'assets', current.relativePath));
  assert.equal(createHash('sha256').update(saved).digest('hex'), asset.id);
  assert.deepEqual(saved, expected);
  assert.equal((await b.get()).content, content);
  assert.equal(offsets[before], 262144);
  assert.ok(!offsets.slice(before).includes(0));
  const pending = await b.request('syncPendingCounts');
  assert.equal(pending.pending + pending.staged, 0);
  t.diagnostic(JSON.stringify({ size: expected.length, resumedAt: offsets[before], peaks: [a.peak(), b.peak()] }));
});

run('离线双向编辑保留双方正文，管理入口作出选择后重启仍保持一致', 0, async (t, { a, b }) => {
  await a.manage('pause');
  await b.manage('pause');
  await save(a, '左端的改动');
  await save(b, '右端的改动');
  await a.manage('resume');
  await b.manage('resume');
  await settle(a, b);
  const conflict = await a.main('conflicts');
  assert.equal(conflict.count, 1);
  const [item] = conflict.items;
  assert.equal(item.nodeId, '20');
  assert.deepEqual(item.versions.map(v => v.value.content).sort(), ['右端的改动', '左端的改动'].sort());
  const choice = item.versions.find(v => v.value.content === '右端的改动');
  const result = await a.main(
    'choose-content',
    '20',
    item.versions.map(v => v.id),
    choice.id,
  );
  assert.equal(result.status, 'applied');
  await settle(a, b);
  await b.stop();
  await b.start();
  await settle(a, b);
  for (const peer of [a, b]) {
    assert.equal((await peer.get()).content, '右端的改动');
    assert.equal((await peer.main('conflicts')).count, 0);
  }
  const history = await a.main('conflict-history');
  assert.ok(history.content.some(row => row.nodeId === '20' && row.versionId === choice.id));
  t.diagnostic('双方正文均可选；选择、重启、重放后冲突归零');
});

run('前台与四个已授权后台库并行重扫，逐库校验落盘且暂停及空闲回收全部后台 Worker', 0, async (t, { a, b }) => {
  const shared = [];
  for (let i = 1; i <= 4; i++) {
    const entry = await a.create('Load' + i, 24 + i);
    const copy = await a.grant(entry, b, 'Replica' + i);
    shared.push({ entry, copy });
  }
  const base = process.memoryUsage.rss(),
    start = performance.now();
  let high = base;
  const sample = () => {
    high = Math.max(high, process.memoryUsage.rss());
  };
  const samples = setInterval(sample, 50);
  try {
    const aIds = new Set(shared.map(s => s.entry.id)),
      bIds = new Set(shared.map(s => s.copy.id));
    const rows = async (peer, ids) => (await peer.status()).libraries.filter(r => ids.has(r.libraryId));
    await Promise.all([a.manage('rescan'), b.manage('rescan')]);
    await until(
      async () => {
        const all = await Promise.all([rows(a, aIds), rows(b, bIds)]);
        for (const [index, peer] of [a, b].entries()) {
          const retry = all[index].find(row => row.phase === 'offline' || row.phase === 'failed');
          if (retry) await peer.manage('rescan', { id: retry.libraryId });
        }
        return all.map(list => list.map(row => row.phase));
      },
      all => all.every(phases => phases.length === 4 && phases.every(p => p === 'complete')),
      '共享库未对齐',
      30000,
    );
    await until(
      () => [a.live.size, b.live.size],
      sizes => sizes.every(n => n === 0),
      '未回收空闲库',
      10000,
    );
    for (const [i, { entry, copy }] of shared.entries()) {
      const source = states(a, entry),
        result = states(b, copy);
      assert.equal(source.length, 25 + i);
      assert.deepEqual(result, source);
    }
    await Promise.all([a.manage('rescan'), b.manage('rescan')]);
    await until(
      () => a.live.size + b.live.size,
      n => n > 0,
      '未重新打开后台库',
    );
    await Promise.all([a.manage('pause'), b.manage('pause')]);
    assert.equal(a.live.size + b.live.size, 0);
    const peaks = [a.peak(), b.peak()];
    assert.ok(peaks.every(n => n >= 1 && n <= 2));
    t.diagnostic(
      JSON.stringify({
        backgroundLibraries: shared.length,
        peaks,
        remaining: a.live.size + b.live.size,
        rssBaseMiB: Math.round(base / 1048576),
        sampledPeakMiB: Math.round(high / 1048576),
        elapsedMs: Math.round(performance.now() - start),
      }),
    );
  } finally {
    clearInterval(samples);
  }
});

test('冲突筛选首屏使用最新列表，迟到目录查询不恢复旧冲突，普通浏览不带冲突条件', { timeout: 15000 }, async t => {
  const scratch = isolatedRoot();
  t.after(() => scratch.dispose());
  const file = join(scratch.dir, 'browser.cjs');
  require('esbuild').buildSync({
    stdin: {
      contents: [
        "export { CardBrowser } from './browser';",
        "export { reloadBrowser } from './browser-reload';",
        "export { loadBrowserConflicts } from './browser-conflicts';",
      ].join('\n'),
      resolveDir: join(__dirname, '../src/ui/browser'),
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: file,
  });
  const { CardBrowser, reloadBrowser, loadBrowserConflicts } = require(file);
  const waiting = Promise.withResolvers(),
    started = Promise.withResolvers();
  const requests = [],
    selection = new Set();
  let items = [{ nodeId: '20', kind: 'content' }];
  const before = Object.getOwnPropertyDescriptor(globalThis, 'window');
  t.after(() => {
    if (before) Object.defineProperty(globalThis, 'window', before);
    else delete globalThis.window;
  });
  globalThis.window = {
    reading: {
      syncConflicts: async () => ({ items }),
      request: async (action, query) => {
        assert.equal(action, 'catalogTree');
        requests.push(query);
        if (requests.length === 1) {
          started.resolve();
          return waiting.promise;
        }
        return query.statuses.includes('conflict') ? [] : [{ parentId: null, items: [{ id: 'normal' }] }];
      },
    },
  };
  const owner = {
    visible: true,
    sequence: 0,
    zone: 'main',
    pickOptions: null,
    folderId: null,
    activeId: null,
    conflicts: new Map(),
    kinds: new Set(),
    statuses: new Set(['conflict']),
    nodes: new Map(),
    parents: new Map(),
    actions: { beforeQuery: async () => {} },
    element: () => ({ value: '' }),
    highlight() {},
    showInformation: async () => {},
    loadConflicts: () => loadBrowserConflicts(CardBrowser.prototype.conflictsHost.call(owner)),
    cardTree: {
      reset: async () => {},
      reveal: async () => {},
      clearSelection: () => selection.clear(),
      selectNode: id => selection.add(id),
      selectionIds: () => selection,
    },
  };
  const host = CardBrowser.prototype.reloadHost.call(owner);
  await host.loadConflicts();
  const stale = reloadBrowser(host);
  await started.promise;
  items = [];
  await host.loadConflicts();
  await reloadBrowser(host);
  waiting.resolve([{ parentId: null, items: [{ id: '20' }] }]);
  await stale;
  assert.deepEqual(requests[0].conflictIds, ['20']);
  assert.deepEqual(requests[1].conflictIds, []);
  assert.equal(owner.total, 0);
  assert.equal(owner.activeId, null);
  owner.statuses = new Set();
  await reloadBrowser(host);
  assert.ok(!Object.hasOwn(requests[2], 'conflictIds'));
  assert.equal(owner.activeId, 'normal');
  assert.deepEqual([...owner.nodes.keys()], ['normal']);
});
