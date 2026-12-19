const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { test } = require('node:test');
const { once } = require('node:events');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Worker } = require('node:worker_threads');
const {
  openLibraryV48,
  StudyService,
  ContentJournal,
  DatabaseClient,
  makeContentVersion,
  createSyncHttpServer,
  createSyncRequestVerifier,
  signedSyncHeaders,
  importAsset,
  complexImageMarkers,
} = require('../dist/storage-test.cjs');

const secret = 'synthetic-history-complex';
const endpoint = '/sync/content/delete';
const declaration = { version: 'test-complex', priorityScale: 'ascending-v1' };

const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=',
  'base64',
);
const PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEklEQVR42mNk+M9QzwAEjDAGACCKAoHzx+8NAAAAAElFTkSuQmCC',
  'base64',
);
const BOX1 = '11111111-1111-4111-8111-111111111111,0.1,0.2,0.3,0.25';
const BOX2 = '22222222-2222-4222-8222-222222222222,0.5,0.5,0.2,0.2';

const historyDigest = ids =>
  createHash('sha256')
    .update(JSON.stringify([...ids].sort()))
    .digest('hex');

async function startFixture(t, setup) {
  const root = mkdtempSync(join(tmpdir(), 'kn-hist-complex-'));
  const libraryDir = join(root, 'library');
  let client,
    server,
    editing = false;
  const errors = [];
  t.after(async () => {
    if (server) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    if (client) await client.close();
    rmSync(root, { recursive: true, force: true });
    assert.deepEqual(errors, []);
  });
  const open = async () => (await openLibraryV48(libraryDir, join(root, 'backup'), Date.now())).repository;
  const db = await open();
  let ctx;
  try {
    ctx = await setup(db, root);
  } finally {
    db.close();
  }
  async function restart() {
    if (client) await client.close();
    client = new DatabaseClient(
      new Worker(join(__dirname, '../dist/worker.cjs'), {
        workerData: { libraryDir, contentSync: true, expectedSchema: 48 },
      }),
      () => {},
    );
    await client.ready;
  }
  await restart();
  const call = (action, payload) => client.request(action, payload);
  server = createSyncHttpServer({
    contentSync: true,
    requirePriorityScale: true,
    passphrase: () => secret,
    verify: createSyncRequestVerifier(':memory:'),
    waitForDatabase: async () => {},
    getVersion: () => declaration.version,
    deviceId: 'desktop-complex',
    promoteLegacyDecisions: async () => {},
    writeConflicts: async () => {},
    onError: e => errors.push(e),
    call(action, payload) {
      if (action === 'syncContentDelete') {
        return call(action, { ...payload, protectedIds: editing ? [ctx.id] : [] });
      }
      return call(action, payload);
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const post = async (data = {}, path = endpoint) => {
    const body = JSON.stringify({ ...declaration, ...data });
    const headers = signedSyncHeaders(secret, 'POST', path, body);
    const res = await fetch('http://127.0.0.1:' + server.address().port + path, { method: 'POST', body, headers });
    return res.ok ? res.json() : res.status;
  };
  return {
    ...ctx,
    call,
    post,
    open,
    restart,
    protect(flag) {
      editing = flag;
    },
  };
}

test('按需 includeReason 返回结构化阻塞原因，未传时保持旧回执格式且守卫冲突对桌面可见', async t => {
  const f = await startFixture(t, async db => {
    const study = await StudyService.create(db);
    const folder = db.create({ kind: 'folder', title: '目录' }).node.id;
    await study.hierarchyChanged();
    const id = db.create({ kind: 'cloze', title: '有历史卡', content: '问题', answer: '答案', parentId: folder }).node
      .id;
    study.register(id);
    study.setEnabled(id, true);
    const snap = study.startDeck(folder, 'cards');
    study.grade({ sessionId: snap.sessionId, token: snap.item.token, revision: snap.item.revision, rating: 3 });
    study.stop('cards');
    const eventId = db.query('SELECT event_id FROM review_log WHERE node_id=?').get(id).event_id;
    const active = new ContentJournal(db).captureDirty().find(v => v.nodeId === id);
    return { id, folder, eventId, active };
  });

  const deletion = makeContentVersion(f.id, [f.active.id], null, 1800000000000);
  const oldDigest = historyDigest([f.eventId]);

  // 1. 不带 includeReason 且摘要不匹配时，保持原回执键集合不含 reason。
  const legacyPending = await f.post({ deletion, historyDigest: historyDigest([]) });
  assert.deepEqual(legacyPending, { nodeId: f.id, deletionId: deletion.id, status: 'pending', headId: null });
  assert.equal('reason' in legacyPending, false);

  // 2. 带 includeReason: true 时，明确返回 history_changed。
  const changed = await f.post({ deletion, historyDigest: historyDigest([]), includeReason: true });
  assert.equal(changed.status, 'pending');
  assert.equal(changed.reason, 'history_changed');

  // 3. 编辑锁激活时带正确摘要，返回 editing，并写入 deletionGuard。
  f.protect(true);
  const whileEditing = await f.post({ deletion, historyDigest: oldDigest, includeReason: true });
  assert.equal(whileEditing.status, 'pending');
  assert.equal(whileEditing.reason, 'editing');
  assert.equal(whileEditing.historyDigest, oldDigest);
  f.protect(false);

  // 4. 在另一端发出撤销/新评价导致守卫历史漂移，再次以旧摘要请求返回 history_undone。
  const db2 = await f.open();
  try {
    db2.query('UPDATE review_log SET undone_at=? WHERE event_id=?').run(Date.now(), f.eventId);
  } finally {
    db2.close();
  }
  await f.restart();
  const undoneReply = await f.post({ deletion, historyDigest: oldDigest, includeReason: true });
  assert.equal(undoneReply.status, 'pending');
  assert.equal(undoneReply.reason, 'history_undone');

  // 5. 模拟挂起删除被 deletionGuard 拦截后，listConflicts 暴露结构冲突而非静默悬挂。
  const db3 = await f.open();
  try {
    const journal = new ContentJournal(db3);
    journal.receive([deletion]);
    db3.setSetting(`syncDeletionGuard:${f.id}`, { head: deletion.id, digest: oldDigest });
    const applyRes = journal.apply(f.id, false);
    assert.equal(applyRes.status, 'pending');
    const conflicts = journal.listConflicts(true);
    assert.ok(conflicts.some(c => c.kind === 'structure' && c.nodeId === f.id && c.headId === deletion.id));
  } finally {
    db3.close();
  }
});

test('混排静图与合法图片遮挡卡支持删除、恢复及同图同遮挡编辑裁决，伪造遮挡被拦截', async t => {
  const f = await startFixture(t, async (db, root) => {
    const fileA = join(root, 'a.png');
    const fileB = join(root, 'b.png');
    writeFileSync(fileA, PNG_A);
    writeFileSync(fileB, PNG_B);
    const assetA = importAsset(db, fileA);
    const assetB = importAsset(db, fileB);
    const folder = db.create({ kind: 'folder', title: '图库' }).node.id;
    const source = db.create({ kind: 'material', title: '原图材料', content: '原文', parentId: folder }).node.id;
    const maskToken = `![[asset:${assetA.id}|ir-mask=${BOX1}]]`;
    const boxesToken = `![[asset:${assetB.id}|320|ir-boxes=${BOX1};${BOX2}]]`;
    const staticToken = `![[asset:${assetB.id}|320|ir-name=fig.png]]`;
    const sourceNode = db.getNode(source);
    const created = db.createImageOcclusionCard(
      sourceNode,
      '遮挡卡',
      `题面 ${maskToken} 附 ${boxesToken}`,
      { quote: '原文', prefix: '', suffix: '', start: 0, section: 'question', highlight: 'cloze' },
    );
    const id = created.id;
    db.save({
      id,
      revision: created.revision,
      title: '遮挡卡',
      content: `题面 ${maskToken} 附 ${boxesToken}`,
      answer: `解析 ${staticToken}`,
    });
    const study = await StudyService.create(db);
    study.register(id);
    const active = new ContentJournal(db).captureDirty().find(v => v.nodeId === id);
    return { id, folder, source, assetA, assetB, active, maskToken, boxesToken, staticToken };
  });

  // 合法复杂图标记解析通过，非法越界遮挡框被拒绝。
  assert.ok(
    complexImageMarkers({
      content: f.active.value.content,
      answer: f.active.value.answer,
      sourceId: f.active.value.sourceId,
      anchor: f.active.value.anchor,
    }),
  );
  assert.equal(
    complexImageMarkers({
      content: `![[asset:${f.assetA.id}|ir-mask=11111111-1111-4111-8111-111111111111,0.9,0.9,0.3,0.3]]`,
      answer: '',
    }),
    null,
  );

  // 1. 删除与直接恢复均成功，且保留完整遮挡与源锚点。
  const deletion = makeContentVersion(f.id, [f.active.id], null, 1800000000100);
  const applied = await f.post({ deletion, historyDigest: historyDigest([]), includeReason: true });
  assert.equal(applied.status, 'applied');
  assert.equal(applied.headId, deletion.id);

  const restored = await f.post({ deletion, restore: true, historyDigest: historyDigest([]), includeReason: true });
  assert.equal(restored.status, 'applied');
  assert.ok(restored.headId && restored.headId !== deletion.id);

  const dbAfterRestore = await f.open();
  try {
    const node = dbAfterRestore.getNode(f.id);
    assert.ok(node);
    assert.equal(node.sourceId, f.source);
    assert.equal(node.content, f.active.value.content);
    assert.equal(node.answer, f.active.value.answer);
  } finally {
    dbAfterRestore.close();
  }

  // 2. 再次分叉：桌面保留同一图与同一遮挡框只改说明文字并裁决保留编辑，重连回报已确认裁决头。
  const dbFork = await f.open();
  let secondDeletion;
  let choiceHead;
  try {
    const journal = new ContentJournal(dbFork);
    const liveHead = journal.inspect(f.id).heads[0];
    secondDeletion = makeContentVersion(f.id, [liveHead.id], null, 1800000000200);
    dbFork.save({
      id: f.id,
      revision: dbFork.getNode(f.id).revision,
      title: '遮挡卡-已修订',
      content: `修订题面 ${f.maskToken} 附 ${f.boxesToken}`,
      answer: `修订解析 ${f.staticToken}`,
    });
    const edited = journal.captureDirty().find(v => v.nodeId === f.id);
    assert.ok(edited);
    journal.receive([secondDeletion]);
    const fork = journal.inspect(f.id);
    assert.equal(fork.heads.length, 2);
    choiceHead = journal.choose(
      f.id,
      fork.heads.map(h => h.id),
      edited.id,
    );
    journal.apply(f.id, false);
  } finally {
    dbFork.close();
  }
  await f.restart();
  const choiceReply = await f.post({
    deletion: secondDeletion,
    historyDigest: historyDigest([]),
    checkEditMirror: true,
    includeReason: true,
  });
  assert.equal(choiceReply.status, 'applied');
  assert.equal(choiceReply.headId, choiceHead.id);
});
