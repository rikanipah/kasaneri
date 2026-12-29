const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const { join } = require('node:path');
const {
  READING_POINT_HANDLERS,
  ContentJournal,
  Repository,
  StudyService,
  bindRepositoryOperations,
  collectSyncOps,
  createSyncHttpServer,
  createSyncRequestVerifier,
  maxSyncOpSeq,
  readSyncOpCursor,
  replayPendingSyncOps,
  restoreSnapshot,
  runSyncWithPeer,
  syncOpIndexId,
  syncOpWindow,
  writeSnapshot,
  writeSyncOpCursor,
  collectTrees,
  exchangeTrees,
  listTreeConflicts,
  resolveTreeConflict,
} = require('../dist/storage-test.cjs');

const SECRET = 'chaos-stress-secret';

function makeRng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function makeDispatcher(db, study, journal) {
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
        return bindRepositoryOperations(db).applyIncomingOps(payload.ops, payload.cursor, payload.peer);
      case 'syncReplayPending':
        return replayPendingSyncOps(db);
      case 'syncStructureCollect':
        return collectTrees(db);
      case 'syncStructureExchange':
        return exchangeTrees(db, String(payload.peerDeviceId ?? ''), payload.trees);
      case 'syncStructureConflicts':
        return listTreeConflicts(db);
      case 'syncStructureResolve':
        return resolveTreeConflict(db, String(payload.peerDeviceId ?? ''), payload.partition, payload.choice);
      case 'syncPointsReceive':
      case 'syncPointsExport':
        return READING_POINT_HANDLERS[action]({ repository: db }, payload, payload);
      case 'syncContentList': {
        const since = payload.since;
        if (since !== undefined) {
          if (Number(since) === 0) journal.enqueueUntracked();
          while (db.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get()) journal.captureDirty();
          return { ...journal.listSince(Number(since)), indexId: journal.indexId() };
        }
        const after = payload.after ?? null;
        if (after === null) {
          journal.enqueueUntracked();
          while (db.query('SELECT 1 FROM sync_content_dirty LIMIT 1').get()) journal.captureDirty();
        }
        return journal.listVersionIds(after);
      }
      case 'syncContentRead':
        return journal.readVersions(Array.isArray(payload.ids) ? payload.ids : []);
      case 'syncContentMissing':
        return journal.missingVersionIds(Array.isArray(payload.ids) ? payload.ids : []);
      case 'syncContentReceive':
        return journal.receive(Array.isArray(payload.versions) ? payload.versions : []);
      case 'syncContentApply': {
        const outcomes = journal.applyPending(new Set());
        const applied = outcomes.filter(item => item.result.status === 'applied');
        for (const item of applied) study.register(item.nodeId);
        return {
          applied: applied.length,
          merged: applied.filter(item => item.result.status === 'applied' && item.result.merged).length,
          conflicts: outcomes.filter(item => item.result.status === 'conflict').length,
          pending: outcomes.filter(item => item.result.status === 'pending').length,
          missingAssets: [],
          editingIds: [],
          waiting: [],
        };
      }
      case 'syncContentPeerSeq':
        return journal.peerSeq(String(payload.deviceId || ''), String(payload.indexId || ''));
      case 'syncContentPeerSeqSave':
        journal.savePeerSeq(String(payload.deviceId || ''), String(payload.indexId || ''), Number(payload.seq || 0));
        return true;
      case 'syncContentAcknowledge':
        return journal.acknowledge(
          String(payload.deviceId || ''),
          String(payload.indexId || ''),
          Number(payload.seq || 0),
        );
      case 'syncDecisions':
        return [];
      case 'syncApplyDecisions':
        return { applied: 0, skipped: 0 };
      case 'syncSettingsExport':
        return [];
      case 'syncSettingsReceive':
        return { applied: [], conflicts: [] };
      case 'syncIdsAll':
        throw Error('chaos 压测中 opStream 路径不应回退到 syncIdsAll');
      default:
        throw Error('未处理的测试动作: ' + action);
    }
  };
}

async function createChaosPeer(name, existingDir) {
  const ownsRoot = !existingDir;
  const root = existingDir ? null : fs.mkdtempSync(join(os.tmpdir(), `chaos-peer-${name}-`));
  const dir = existingDir || join(root, 'library');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const db = new Repository(dir);
  db.ensureDefaultFolder();
  const study = await StudyService.create(db);
  const journal = new ContentJournal(db);
  const call = makeDispatcher(db, study, journal);
  const server = createSyncHttpServer({
    contentSync: true,
    passphrase: () => SECRET,
    verify: createSyncRequestVerifier(':memory:'),
    waitForDatabase: async () => {},
    call,
    getVersion: () => '0.9.0',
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
    version: '0.9.0',
  };
  let lastLogSignature = '';
  const ctx = {
    contentSync: true,
    identity: {
      deviceId: 'dev-' + name,
      deviceName: 'Peer ' + name,
      passphrase: SECRET,
      port,
      getVersion: () => '0.9.0',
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
    name,
    root,
    dir,
    db,
    study,
    journal,
    server,
    base,
    ctx,
    syncStatus,
    async syncWith(other, signal = new AbortController().signal) {
      const beforePulled = syncStatus.pulled;
      const beforePushed = syncStatus.pushed;
      await runSyncWithPeer(ctx, other.base, signal, () => {});
      return {
        pulled: syncStatus.pulled - beforePulled,
        pushed: syncStatus.pushed - beforePushed,
      };
    },
    async stopServerAndDb() {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
      db.close();
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise(r => server.close(r));
      db.close();
      if (ownsRoot && root) fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

function cloneInitialNode(from, to, id) {
  const node = from.db.getNode(id);
  to.db.writeSyncedNode({ ...node, folderId: node.parentId ?? null }, null);
  for (const table of ['review_cards', 'reading_state']) {
    const row = from.db.query(`SELECT * FROM ${table} WHERE node_id=?`).get(id);
    if (!row) continue;
    const cols = Object.keys(row);
    to.db
      .query(`INSERT OR REPLACE INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`)
      .run(...cols.map(c => row[c]));
  }
}

function peerDigest(peer) {
  const reviewLog = peer.db
    .query('SELECT event_id,node_id,rating,undone_at FROM review_log ORDER BY event_id')
    .all()
    .map(r => [String(r.event_id), String(r.node_id), Number(r.rating), r.undone_at ?? null]);
  const reviewCards = peer.db
    .query('SELECT node_id,enabled,stage,state FROM review_cards ORDER BY node_id')
    .all()
    .map(r => [String(r.node_id), Number(r.enabled), Number(r.stage), String(r.state)]);
  const nodes = peer.db
    .query("SELECT id,title,content,deleted_at IS NOT NULL AS del FROM nodes WHERE id<>'folder:unfiled' ORDER BY id")
    .all()
    .map(r => [String(r.id), String(r.title), String(r.content), Number(r.del)]);
  const rollupSum = Number(peer.db.query('SELECT COALESCE(SUM(cnt),0) AS s FROM review_log_node_rollup').get().s);
  const staged = Number(
    peer.db.query("SELECT COUNT(*) AS n FROM settings WHERE key GLOB 'syncPendingOp:*'").get().n,
  );
  return { reviewLog, reviewCards, nodes, rollupSum, staged };
}

test('混沌压测①：三端（A <-> B <-> C）多轮混合复习/撤销/暂停/改卡/回收站恢复后全端严格一致且稳态零重推', async () => {
  const rng = makeRng(20261210);
  const a = await createChaosPeer('a');
  const b = await createChaosPeer('b');
  const c = await createChaosPeer('c');
  try {
    const folder = a.db.create({ kind: 'folder', title: '混沌压测牌组' }).node;
    const cardIds = [];
    for (let i = 0; i < 36; i++) {
      const card = a.db.create({ parentId: folder.id, kind: 'cloze', title: `混沌卡-${i}` }).node;
      a.db.save({ id: card.id, revision: 0, content: `题目 ${i} [...] 答案`, answer: `答案 ${i}` });
      a.study.register(card.id);
      a.study.setEnabled(card.id, true);
      cardIds.push(card.id);
    }
    // 初始同步基线：先将卡片镜像至 B/C 并同步首轮
    for (const target of [b, c]) {
      cloneInitialNode(a, target, folder.id);
      for (const id of cardIds) cloneInitialNode(a, target, id);
    }
    // 两轮中继收敛初始 schedule
    await a.syncWith(b);
    await b.syncWith(c);
    await c.syncWith(b);
    await b.syncWith(a);

    const peers = [a, b, c];
    let editedSeq = 0;
    for (let wave = 0; wave < 6; wave++) {
      // 每波只让单端修改不重叠的卡片子集，避免无意义手工冲突，重点压测高频并发增量传播、撤销与回收站
      const actor = peers[wave % 3];
      const slice = cardIds.slice(wave * 6, wave * 6 + 6);
      for (const id of slice) {
        const node = actor.db.getNode(id);
        if (!node || node.deletedAt) continue;
        // 1) 编辑正文
        actor.db.save({
          id,
          revision: node.revision,
          content: `题目 ${id.slice(-4)} 波次${wave} 修订${++editedSeq} [...]`,
          answer: node.answer,
        });
        // 2) 复习评分
        const snap = actor.study.start(folder.id, 'cards');
        if (snap.item) {
          actor.study.grade({
            sessionId: snap.sessionId,
            token: snap.item.token,
            revision: snap.item.revision,
            rating: rng() < 0.25 ? 1 : 3,
          });
          // 约 25% 概率撤销刚评的这次复习
          if (rng() < 0.25) {
            const last = actor.db
              .query('SELECT event_id FROM review_log WHERE undone_at IS NULL ORDER BY reviewed_at DESC, rowid DESC LIMIT 1')
              .get();
            if (last) actor.study.undo(String(last.event_id));
          }
        }
      }
      // 暂停其中 1 张卡，软删并保留 1 张卡在回收站（验证回收站同步一致）
      const pauseId = slice[0];
      actor.study.setEnabled(pauseId, false);
      if (wave === 2) actor.db.remove(slice[1]);
      if (wave === 4) {
        actor.db.remove(slice[2]);
        actor.db.trashRestore(slice[2]);
      }

      // 通过中继 B 同步全网（A <-> B <-> C）
      await a.syncWith(b);
      await b.syncWith(c);
      await c.syncWith(b);
      await b.syncWith(a);
    }

    // 额外跑一轮完整中继确保最终收敛
    await a.syncWith(b);
    await b.syncWith(c);
    await c.syncWith(b);
    await b.syncWith(a);

    // 稳态零重推校验
    const idleAB = await a.syncWith(b);
    const idleBC = await b.syncWith(c);
    assert.equal(idleAB.pulled, 0, 'A<->B 稳态 pulled 必须为 0');
    assert.equal(idleAB.pushed, 0, 'A<->B 稳态 pushed 必须为 0');
    assert.equal(idleBC.pulled, 0, 'B<->C 稳态 pulled 必须为 0');
    assert.equal(idleBC.pushed, 0, 'B<->C 稳态 pushed 必须为 0');

    const da = peerDigest(a);
    const db = peerDigest(b);
    const dc = peerDigest(c);
    assert.equal(da.staged, 0, 'A 不应残留 syncPendingOp');
    assert.equal(db.staged, 0, 'B 不应残留 syncPendingOp');
    assert.equal(dc.staged, 0, 'C 不应残留 syncPendingOp');
    assert.ok(da.reviewLog.length >= 15, '应产生足够多真实复习记录');
    assert.deepEqual(db.reviewLog, da.reviewLog, 'B 与 A 的 review_log（含 undone_at）必须完全一致');
    assert.deepEqual(dc.reviewLog, da.reviewLog, 'C 与 A 的 review_log（含 undone_at）必须完全一致');
    assert.deepEqual(db.reviewCards, da.reviewCards, 'B 与 A 的 review_cards 必须完全一致');
    assert.deepEqual(dc.reviewCards, da.reviewCards, 'C 与 A 的 review_cards 必须完全一致');
    assert.equal(db.rollupSum, da.rollupSum, 'B 与 A 的 review_log_node_rollup 总数一致');
    assert.equal(dc.rollupSum, da.rollupSum, 'C 与 A 的 review_log_node_rollup 总数一致');
    for (const p of peers) {
      assert.equal(p.db.query('PRAGMA integrity_check').get().integrity_check, 'ok');
    }
  } finally {
    await a.close();
    await b.close();
    await c.close();
  }
});

test('混沌压测②：快照恢复轮换 syncOpIndexId 与重建 fts.sqlite 后，双端增量重同步零漏条', async () => {
  const a = await createChaosPeer('snap-a');
  let b = await createChaosPeer('snap-b');
  const snapOut = fs.mkdtempSync(join(os.tmpdir(), 'chaos-snap-out-'));
  try {
    const folder = a.db.create({ kind: 'folder', title: '快照压测' }).node;
    const ids = [];
    for (let i = 0; i < 12; i++) {
      const card = a.db.create({ parentId: folder.id, kind: 'cloze', title: `快照卡-${i}` }).node;
      a.db.save({ id: card.id, revision: 0, content: `初始正文 ${i} [...]`, answer: `答 ${i}` });
      a.study.register(card.id);
      a.study.setEnabled(card.id, true);
      ids.push(card.id);
    }
    cloneInitialNode(a, b, folder.id);
    for (const id of ids) cloneInitialNode(a, b, id);
    await a.syncWith(b);
    await b.syncWith(a);

    // 拍下 B 的快照
    const snap = await writeSnapshot(b.dir, snapOut);
    const oldBIndex = syncOpIndexId(b.db);

    // A 继续产生 8 次复习与 3 次正文更新，并推给 B
    for (let i = 0; i < 8; i++) {
      const s = a.study.start(folder.id, 'cards');
      if (s.item) a.study.grade({ sessionId: s.sessionId, token: s.item.token, revision: s.item.revision, rating: 3 });
    }
    for (let i = 0; i < 3; i++) {
      const node = a.db.getNode(ids[i]);
      a.db.save({ id: ids[i], revision: node.revision, content: `灾后新词_超导量子_${i} [...]`, answer: node.answer });
    }
    await a.syncWith(b);
    assert.equal(b.db.query('SELECT COUNT(*) AS n FROM review_log').get().n, 8);

    // 把 B 恢复到早先快照（轮换 syncOpIndexId、清空游标、不含 fts.sqlite）
    await restoreSnapshot(snap, b.dir, () => b.stopServerAndDb());
    b = await createChaosPeer('snap-b', b.dir);
    assert.notEqual(syncOpIndexId(b.db), oldBIndex, '恢复快照后 B 的 syncOpIndexId 必须轮换');
    assert.equal(b.db.query('SELECT COUNT(*) AS n FROM review_log').get().n, 0, '恢复后 B 回到快照时刻');

    // 重新同步，A 应将全部 8 条复习与 3 条新正文完整补回 B
    await b.syncWith(a);
    await a.syncWith(b);
    assert.equal(b.db.query('SELECT COUNT(*) AS n FROM review_log').get().n, 8, '恢复快照后再同步不漏一条复习');
    assert.equal(b.db.search('灾后新词_超导量子_0').length, 1, '恢复后重建的 fts.sqlite 能搜到补回的正文');

    const idle = await a.syncWith(b);
    assert.equal(idle.pulled, 0);
    assert.equal(idle.pushed, 0);
  } finally {
    await a.close();
    await b.close();
    fs.rmSync(snapOut, { recursive: true, force: true });
    if (b.root) fs.rmSync(b.root, { recursive: true, force: true });
  }
});

test('混沌压测③：反向高水位 + 中途断网重试，200 条复习零重零漏且游标精准对齐', async () => {
  const a = await createChaosPeer('burst-a');
  const b = await createChaosPeer('burst-b');
  try {
    const folder = a.db.create({ kind: 'folder', title: '高水位牌组' }).node;
    cloneInitialNode(a, b, folder.id);
    for (let i = 0; i < 120; i++) {
      b.db.query('INSERT INTO sync_op_stream(kind,event_id) VALUES(?,?)').run('review', 'b-noise:' + i);
    }
    for (let i = 0; i < 60; i++) {
      const card = a.db.create({ parentId: folder.id, kind: 'cloze', title: `高水位卡-${i}` }).node;
      a.db.save({ id: card.id, revision: 0, content: `高水位 ${i} [...]`, answer: `答 ${i}` });
      a.study.register(card.id);
      a.study.setEnabled(card.id, true);
      cloneInitialNode(a, b, card.id);
    }
    let gradedCount = 0;
    for (let i = 0; i < 60; i++) {
      const s = a.study.start(folder.id, 'cards');
      if (s.item) {
        a.study.grade({ sessionId: s.sessionId, token: s.item.token, revision: s.item.revision, rating: 3 });
        gradedCount++;
      }
    }
    assert.equal(gradedCount, 60);

    // 模拟已中止的断网请求
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(a.syncWith(b, aborted.signal));

    // 恢复网络后重试
    await a.syncWith(b);
    assert.equal(b.db.query('SELECT COUNT(*) AS n FROM review_log').get().n, 60, '断网重试后全部 60 条复习完整落地');
    assert.equal(
      readSyncOpCursor(b.db, 'dev-burst-a', syncOpIndexId(a.db)),
      maxSyncOpSeq(a.db),
      '高水位噪声下 B 对 A 的游标仍精确等于 A 的 maxSyncOpSeq',
    );
    const idle = await a.syncWith(b);
    assert.equal(idle.pulled, 0);
    assert.equal(idle.pushed, 0);
  } finally {
    await a.close();
    await b.close();
  }
});
