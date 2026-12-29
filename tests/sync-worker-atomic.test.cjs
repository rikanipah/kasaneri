const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const { join, resolve } = require('node:path');
const { Worker } = require('node:worker_threads');
const { Repository, StudyService, collectSyncOps, readSyncOpCursor, DatabaseClient } = require('../dist/storage-test.cjs');

test('真实 Worker 游标失败后关闭重开：历史与游标同退，重试同进', async () => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'worker-fault-'));
  const libraryDir = join(root, 'library'), trashDir = join(root, 'trash');
  const peer = new Repository(join(root, 'source'));
  async function request(run) {
    const worker = new Worker(resolve('dist/worker.cjs'), { workerData: { libraryDir, trashDir, locale: 'zh-CN' } });
    const client = new DatabaseClient(worker, () => {});
    try { await client.ready; return await run(client); } finally { await client.close(); }
  }
  function inspect(run) {
    const db = new Repository(libraryDir, trashDir);
    try { run(db); } finally { db.close(); }
  }
  try {
    const study = await StudyService.create(peer);
    const parentId = peer.ensureDefaultFolder();
    const card = peer.create({ parentId, kind: 'cloze', title: 'Worker', content: 'Q', answer: 'A' }).node;
    study.register(card.id);
    study.setEnabled(card.id, true);
    const target = new Repository(libraryDir, trashDir);
    try {
      const folderId = target.ensureDefaultFolder();
      target.writeSyncedNode({ ...peer.getNode(card.id), folderId, parentId: folderId }, null);
      const receiver = await StudyService.create(target);
      receiver.register(card.id);
      receiver.setEnabled(card.id, true);
      target.db.exec("CREATE TRIGGER reject_watermark BEFORE INSERT ON sync_op_peer_cursor BEGIN SELECT RAISE(ABORT,'write rejected'); END");
    } finally { target.close(); }
    const { sessionId, item } = study.start(null, 'cards');
    const eventId = item.token;
    study.grade({ sessionId, token: eventId, revision: item.revision, rating: 3 });
    const ops = collectSyncOps(peer, [eventId]);
    const cursor = { deviceId: 'device-1', indexId: 'stream-1', seq: 13 };
    const count = db => db.query('SELECT count(*) n FROM review_log WHERE event_id=?').get(eventId).n;
    await request(client => assert.rejects(client.request('syncApplyOps', { ops, cursor }), /write rejected/));
    inspect(db => {
      assert.equal(count(db), 0);
      assert.equal(readSyncOpCursor(db, cursor.deviceId, cursor.indexId), 0);
      db.db.exec('DROP TRIGGER reject_watermark');
    });
    await request(async client => {
      const result = await client.request('syncApplyOps', { ops, cursor });
      assert.equal(result.applied, 1);
      assert.equal(result.savedSeq, cursor.seq);
    });
    inspect(db => {
      assert.equal(count(db), 1);
      assert.equal(readSyncOpCursor(db, cursor.deviceId, cursor.indexId), cursor.seq);
    });
  } finally { peer.close(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); }
});
