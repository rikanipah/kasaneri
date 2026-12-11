const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const { join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  DatabaseClient,
  Repository,
  StudyService,
  applySyncOps,
  collectSyncOps,
  createEventIndexReader,
  createSyncHttpServer,
  createSyncRequestVerifier,
  maxSyncOpSeq,
  readSyncOpCursor,
  replayPendingSyncOps,
  runSyncWithPeer,
  syncOpIndexId,
  syncOpWindow,
  syncPeerPost,
  writeSyncOpCursor,
} = require('../dist/storage-test.cjs');

const SECRET = 'op-stream-http-secret';

function makeDispatcher(db) {
  return async (action, payload = {}) => {
    switch (action) {
      case 'syncOpIndex':
        return syncOpIndexId(db);
      case 'syncOpsStreamMax':
        return maxSyncOpSeq(db);
      case 'syncOpsStream': {
        const sinceSeq = Number(payload.sinceSeq);
        const limit = Number(payload.limit);
        const indexId = String(payload.indexId ?? '');
        const streamIndex = syncOpIndexId(db);
        if (indexId && indexId !== streamIndex)
          return { indexId: streamIndex, ops: [], nextSeq: 0, reset: true, more: false };
        const win = syncOpWindow(db, sinceSeq, Math.min(limit, 5000), payload.studyChanges === 1);
        return {
          indexId: streamIndex,
          ops: collectSyncOps(db, win.ids),
          nextSeq: win.nextSeq,
          more: win.more,
        };
      }
      case 'syncOpCursor': {
        const deviceId = String(payload.deviceId ?? '');
        const indexId = String(payload.indexId ?? '');
        if (payload.seq === undefined) return readSyncOpCursor(db, deviceId, indexId);
        writeSyncOpCursor(db, deviceId, indexId, Number(payload.seq));
        return Number(payload.seq);
      }
      case 'syncApplyOps':
        return applySyncOps(db, Array.isArray(payload.ops) ? payload.ops : []);
      case 'syncReplayPending':
        return replayPendingSyncOps(db);
      case 'syncDecisions':
        return [];
      case 'syncApplyDecisions':
        return { applied: 0, skipped: 0 };
      case 'syncSettingsExport':
        return [];
      case 'syncSettingsReceive':
        return { applied: [], conflicts: [] };
      case 'syncIdsAll':
        throw Error('opStream 路径不应回退到 syncIdsAll');
      default:
        throw Error('未处理的测试动作: ' + action);
    }
  };
}

async function createPeer(name) {
  const dir = fs.mkdtempSync(join(os.tmpdir(), `opstream-peer-${name}-`));
  const db = new Repository(dir);
  db.ensureDefaultFolder();
  const study = await StudyService.create(db);
  const call = makeDispatcher(db);
  const server = createSyncHttpServer({
    contentSync: false,
    passphrase: () => SECRET,
    verify: createSyncRequestVerifier(':memory:'),
    waitForDatabase: async () => {},
    call,
    getVersion: () => '1.305.235',
    deviceId: 'dev-' + name,
    async promoteLegacyDecisions() {},
    async writeConflicts() {},
    onError(err) {
      throw err;
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const base = `127.0.0.1:${port}`;
  const syncStatus = {
    pulled: 0,
    pushed: 0,
    peerBuilds: {},
    peerVersions: {},
    version: '1.305.235',
  };
  let lastLogSignature = '';
  const ctx = {
    contentSync: false,
    identity: {
      deviceId: 'dev-' + name,
      deviceName: 'Peer ' + name,
      passphrase: SECRET,
      port,
      getVersion: () => '1.305.235',
    },
    status: syncStatus,
    state: {
      call,
      nudgeAddresses: new Set(),
      reportedPeerVersions: new Map(),
      contentWaitByDevice: new Map(),
    },
    log: {
      writeLog() {},
      pushSyncLog() {},
      getLastLogSignature: () => lastLogSignature,
      setLastLogSignature(sig) {
        lastLogSignature = sig;
      },
      recordFailure(_k, _p, _a, msg) {
        throw Error(msg);
      },
    },
    sync: {
      async writeConflicts() {},
      async promoteLegacyDecisions() {},
      saveLastOk() {},
      async refreshPendingCounts() {},
    },
  };
  return {
    dir,
    db,
    study,
    server,
    base,
    ctx,
    syncStatus,
    async syncWith(other) {
      const beforePulled = syncStatus.pulled;
      const beforePushed = syncStatus.pushed;
      await runSyncWithPeer(ctx, other.base, new AbortController().signal, () => {});
      return {
        pulled: syncStatus.pulled - beforePulled,
        pushed: syncStatus.pushed - beforePushed,
      };
    },
    async close() {
      await new Promise(r => server.close(r));
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function cloneRow(to, table, row) {
  if (!row) return;
  const cols = Object.keys(row);
  to.db
    .query(`INSERT OR REPLACE INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`)
    .run(...cols.map(c => row[c]));
}

function mirrorNode(from, to, id) {
  const node = from.db.getNode(id);
  to.db.writeSyncedNode({ ...node, folderId: node.parentId ?? null }, null);
  cloneRow(to, 'review_cards', from.db.query('SELECT * FROM review_cards WHERE node_id=?').get(id));
  cloneRow(to, 'reading_state', from.db.query('SELECT * FROM reading_state WHERE node_id=?').get(id));
}

function createCard(peer, folderId, title, content = '问 [...] 答', answer = '答') {
  const card = peer.db.create({ parentId: folderId, kind: 'cloze', title }).node;
  peer.db.save({ id: card.id, revision: 0, content, answer });
  peer.study.register(card.id);
  peer.study.setEnabled(card.id, true);
  return card;
}

function reviewCard(peer, folderId, rating = 3) {
  const snap = peer.study.start(folderId, 'cards');
  assert.ok(snap.item, '应存在待复习卡片');
  const res = peer.study.grade({
    sessionId: snap.sessionId,
    token: snap.item.token,
    revision: snap.item.revision,
    rating,
  });
  const row = peer.db.query('SELECT event_id FROM review_log ORDER BY reviewed_at DESC, rowid DESC LIMIT 1').get();
  return { ...res, eventId: String(row.event_id) };
}

test('双端真实 HTTP 增量同步：次轮零重推且反向水位不串序号空间', async () => {
  const a = await createPeer('a');
  const b = await createPeer('b');
  try {
    const folder = a.db.create({ kind: 'folder', title: 'Deck' }).node;
    const c1 = createCard(a, folder.id, '卡1');
    const c2 = createCard(a, folder.id, '卡2');
    mirrorNode(a, b, folder.id);
    mirrorNode(a, b, c1.id);
    mirrorNode(a, b, c2.id);

    reviewCard(a, folder.id, 3);
    reviewCard(a, folder.id, 3);
    const seqAAfterTwo = maxSyncOpSeq(a.db);
    assert.ok(seqAAfterTwo >= 2);

    const round1 = await a.syncWith(b);
    assert.ok(round1.pushed >= 2, '首轮应推送两条复习事件');
    assert.equal(b.db.query('SELECT COUNT(*) AS n FROM review_log').get().n, 2, 'B 端收到两条复习记录');
    const indexA = syncOpIndexId(a.db);
    assert.equal(readSyncOpCursor(b.db, 'dev-a', indexA), seqAAfterTwo, 'B 端记录 A 的游标应等于 A 的 seq');

    // 验证 /sync/ping 直接返回非零 opCursor
    const ping = await syncPeerPost(b.base, SECRET)('/sync/ping', {
      deviceId: 'dev-a',
      name: 'Peer a',
      port: a.ctx.port,
      opIndex: indexA,
    });
    assert.equal(ping.opCursor, seqAAfterTwo, '/sync/ping 应按对端 opIndex 返回正确游标');

    // 无新增紧接着跑第 2 轮，必须 pulled === 0 && pushed === 0
    const round2 = await a.syncWith(b);
    assert.equal(round2.pulled, 0, '次轮无新增应 pulled === 0');
    assert.equal(round2.pushed, 0, '次轮无新增应 pushed === 0');

    // 反向水位测试：在 B 上制造远多于 A 的事件，验证不会串用 B 的 seq 空间
    for (let i = 0; i < 60; i++) {
      b.db.query('INSERT INTO sync_op_stream(kind,event_id) VALUES(?,?)').run('review', 'dummy-b:' + i);
    }
    const maxSeqB = maxSyncOpSeq(b.db);
    assert.ok(maxSeqB >= 60);

    const c3 = createCard(a, folder.id, '卡3');
    mirrorNode(a, b, c3.id);
    reviewCard(a, folder.id, 3);
    const seqAAfterThree = maxSyncOpSeq(a.db);
    assert.ok(seqAAfterThree > seqAAfterTwo && seqAAfterThree < maxSeqB);

    const round3 = await a.syncWith(b);
    assert.ok(round3.pushed >= 1, 'A 新增的复习应成功推给 B');
    assert.equal(
      readSyncOpCursor(b.db, 'dev-a', indexA),
      seqAAfterThree,
      'B 记录的 (A, indexA) 游标必须严格等于 A 的 seq，不能被 B 的 seq 污染',
    );
    assert.equal(b.db.query('SELECT COUNT(*) AS n FROM review_log').get().n, 3);

    // A 再新增 1 条，验证后续事件依然完整到达不漏一条
    const c4 = createCard(a, folder.id, '卡4');
    mirrorNode(a, b, c4.id);
    reviewCard(a, folder.id, 3);
    const round4 = await a.syncWith(b);
    assert.ok(round4.pushed >= 1);
    assert.equal(b.db.query('SELECT COUNT(*) AS n FROM review_log').get().n, 4, 'A 后续新增事件完整到达不漏');
  } finally {
    await a.close();
    await b.close();
  }
});

test('schema 45 下排程变更（暂停/搁置）通过 opStream 增量同步到对端', async () => {
  const a = await createPeer('sched-a');
  const b = await createPeer('sched-b');
  try {
    const folder = a.db.create({ kind: 'folder', title: 'Deck' }).node;
    const card = createCard(a, folder.id, '待暂停卡');
    mirrorNode(a, b, folder.id);
    mirrorNode(a, b, card.id);

    a.study.setEnabled(card.id, false);
    const beforeOps = b.db.query("SELECT COUNT(*) AS n FROM study_operations WHERE kind='schedule'").get().n;
    assert.equal(beforeOps, 0);

    const round1 = await a.syncWith(b);
    assert.ok(round1.pushed >= 1, '排程变更应进入 opStream 并推送');
    const afterOps = b.db.query("SELECT COUNT(*) AS n FROM study_operations WHERE kind='schedule'").get().n;
    assert.ok(afterOps >= 1, 'B 端应收到 schedule 类型的 study_operations');
    const reviewRowB = b.db.query('SELECT enabled FROM review_cards WHERE node_id=?').get(card.id);
    assert.equal(Number(reviewRowB.enabled), 0, 'B 端卡片暂停状态应与 A 一致');

    const round2 = await a.syncWith(b);
    assert.equal(round2.pulled, 0);
    assert.equal(round2.pushed, 0);
  } finally {
    await a.close();
    await b.close();
  }
});

test('撤销已同步的复习后，对端状态与 undone_at 同步回退', async () => {
  const a = await createPeer('undo-a');
  const b = await createPeer('undo-b');
  try {
    const folder = a.db.create({ kind: 'folder', title: 'Deck' }).node;
    const card = createCard(a, folder.id, '撤销卡');
    mirrorNode(a, b, folder.id);
    mirrorNode(a, b, card.id);

    const beforeStateA = String(a.db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
    const graded = reviewCard(a, folder.id, 3);
    const eventId = graded.eventId;
    assert.ok(eventId);

    await a.syncWith(b);
    const bLogBefore = b.db.query('SELECT undone_at FROM review_log WHERE event_id=?').get(eventId);
    assert.ok(bLogBefore && bLogBefore.undone_at === null, '首次同步后 B 端收到未撤销复习记录');

    a.study.undo(eventId);
    const round2 = await a.syncWith(b);
    assert.ok(round2.pushed >= 1, '撤销后应有增量事件推送给 B');

    const bLogAfter = b.db.query('SELECT undone_at FROM review_log WHERE event_id=?').get(eventId);
    assert.ok(bLogAfter && bLogAfter.undone_at !== null, 'B 端 review_log.undone_at 应同步更新');
    const afterStateB = String(b.db.query('SELECT state FROM review_cards WHERE node_id=?').get(card.id).state);
    assert.equal(afterStateB, beforeStateA, 'B 端卡片复习状态应回退到撤销前');
  } finally {
    await a.close();
    await b.close();
  }
});

test('三端中继（A -> B -> C）：B 收到 A 的复习后能继续通过 opStream 传给 C', async () => {
  const a = await createPeer('relay-a');
  const b = await createPeer('relay-b');
  const c = await createPeer('relay-c');
  try {
    const folder = a.db.create({ kind: 'folder', title: 'Deck' }).node;
    const card = createCard(a, folder.id, '中继卡');
    for (const peer of [b, c]) {
      mirrorNode(a, peer, folder.id);
      mirrorNode(a, peer, card.id);
    }

    const graded = reviewCard(a, folder.id, 3);
    await a.syncWith(b);
    assert.equal(b.db.query('SELECT COUNT(*) AS n FROM review_log WHERE event_id=?').get(graded.eventId).n, 1);

    const relay = await b.syncWith(c);
    assert.ok(relay.pushed >= 1, 'B 应通过 opStream 将从 A 收到的复习继续推给 C');
    assert.equal(
      c.db.query('SELECT COUNT(*) AS n FROM review_log WHERE event_id=?').get(graded.eventId).n,
      1,
      'C 端应收到 A 的复习记录',
    );
  } finally {
    await a.close();
    await b.close();
    await c.close();
  }
});

test('惰性 EventIndexReader：打开资料库不预挂临时触发器，Worker 仅在 syncIdsAll 时按需初始化', async () => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'lazy-index-repo-'));
  const db = new Repository(dir);
  try {
    const before = db
      .query("SELECT name FROM sqlite_temp_master WHERE name LIKE 'sync_event_index%'")
      .all();
    assert.equal(before.length, 0, '打开资料库不应预挂 sync_event_index 临时表或触发器');
    createEventIndexReader(db);
    const after = db
      .query("SELECT name FROM sqlite_temp_master WHERE name LIKE 'sync_event_index%'")
      .all();
    assert.ok(after.length > 0, '显式创建 EventIndexReader 后才挂载临时触发器');
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }

  // 验证真实 Worker 线程中 opStream 动作正常且 syncIdsAll 仍可按需懒加载
  const workerDir = fs.mkdtempSync(join(os.tmpdir(), 'lazy-index-worker-'));
  const worker = new Worker(resolve('dist/worker.cjs'), {
    workerData: { libraryDir: workerDir, trashDir: join(workerDir, '..', 'trash-lazy'), locale: 'zh-CN' },
  });
  const client = new DatabaseClient(worker, () => {});
  try {
    const idx = await client.request('syncOpIndex');
    assert.equal(typeof idx, 'string');
    assert.ok(idx.length > 0);
    const maxSeq = await client.request('syncOpsStreamMax');
    assert.equal(typeof maxSeq, 'number');
    const ids = await client.request('syncIdsAll', { studyChanges: 1 });
    assert.ok(Array.isArray(ids), '兼容旧端的 syncIdsAll 按需触发时仍正常工作');
  } finally {
    await client.close();
    fs.rmSync(workerDir, { recursive: true, force: true });
  }

  // 源码级防回退守卫：确认 worker 启动路径不直接调用 createEventIndexReader
  const workerSource = fs.readFileSync(resolve('src/worker/worker.ts'), 'utf8');
  const calls = workerSource.match(/createEventIndexReader\(/g) || [];
  assert.equal(calls.length, 1, 'worker.ts 中仅应有一处惰性调用 createEventIndexReader');
});
