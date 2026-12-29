'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash, createHmac } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const {
  Repository,
  RustStorageSession,
  deviceProof,
  eventIdsDigest,
  expiredSnapshots,
  requestToken,
  rustSync,
  signedSyncHeaders,
  snapshotsToPrune,
  syncToken,
} = require('../dist/storage-test.cjs');

test('Stage 2c: Rust kn-sync HMAC auth, replay guard, clock skew & handshake match Node crypto byte-for-byte', () => {
  const pass = 'kasaneri-测试口令-2026';
  const expectedProof = createHmac('sha256', pass)
    .update(JSON.stringify(['kasaneri-device-v1', 'chal-123', 'dev-abc']))
    .digest('hex');
  assert.equal(deviceProof(pass, 'chal-123', 'dev-abc'), expectedProof);

  const expectedV1 = createHmac('sha256', createHash('sha256').update('ir-sync-v1:' + pass).digest())
    .update('POST /sync/ops {"k":1}')
    .digest('hex');
  assert.equal(syncToken(pass, 'POST', '/sync/ops', '{"k":1}'), expectedV1);

  const now = 1766660000000;
  const nonce = '11111111-2222-4333-8444-555555555555';
  const expectedV2 = createHmac('sha256', createHash('sha256').update('ir-sync-v2:' + pass).digest())
    .update(JSON.stringify(['POST', '/sync/ops', '{"k":1}', String(now), nonce]))
    .digest('hex');
  assert.equal(requestToken(pass, 'POST', '/sync/ops', '{"k":1}', String(now), nonce), expectedV2);

  const headers = signedSyncHeaders(pass, 'POST', '/sync/ops', '{"k":1}', now);
  const verifyPayload = {
    protocol: headers['x-sync-protocol'],
    time: headers['x-sync-time'],
    nonce: headers['x-sync-nonce'],
    token: headers['x-sync-token'],
    passphrase: pass,
    method: 'POST',
    path: '/sync/ops',
    body: '{"k":1}',
    nowMs: now + 500,
  };
  assert.equal(rustSync.verifyRequest(verifyPayload), 0);
  assert.equal(rustSync.verifyRequest(verifyPayload), 409);
  assert.equal(rustSync.verifyRequest({ ...verifyPayload, nowMs: now + 180_000 }), 408);
  assert.equal(rustSync.verifyRequest({ ...verifyPayload, passphrase: 'bad' }), 401);

  assert.equal(
    rustSync.checkPeer(
      {
        app: 'leafloop',
        version: '0.10.0',
        deviceId: 'peer-2',
        priorityScale: 'ascending-v1',
        contentVersions: 1,
        studyChanges: 1,
        eventReceipts: 1,
        discardReceipts: 1,
        nowMs: now,
      },
      '0.10.0',
      'peer-1',
      now + 1000,
    ),
    true,
  );
});

test('Stage 2c: Rust kn-sync event digest, 256-bucket diff, 3-way content merge & retention plan', () => {
  const ids = ['ev-c', 'ev-a', 'ev-b', 'ev-a'];
  const expectedDigest = createHash('sha256')
    .update(JSON.stringify(['ev-a', 'ev-b', 'ev-c']))
    .digest('hex');
  assert.equal(eventIdsDigest(ids), expectedDigest);

  const diff = rustSync.eventDiff(['a', 'b'], ['b', 'c']);
  assert.equal(diff.identical, false);
  assert.deepEqual(diff.missingLocally, ['c']);
  assert.deepEqual(diff.missingRemotely, ['a']);

  const b1 = rustSync.eventBuckets(['a', 'b']);
  const b2 = rustSync.eventBuckets(['b', 'c']);
  assert.ok(rustSync.diffBuckets(b1, b2).length >= 1);

  const merged = rustSync.mergeContent({
    base: { versionId: 'v0', parents: [], title: '原题', content: '原文', answer: '原答', tags: ['a'], deleted: false },
    local: { versionId: 'v1', parents: ['v0'], title: '改题', content: '原文', answer: '原答', tags: ['a', 'b'], deleted: false },
    remote: { versionId: 'v2', parents: ['v0'], title: '原题', content: '改文', answer: '原答', tags: ['a', 'c'], deleted: false },
  });
  assert.equal(merged.status, 'conflict');
  assert.equal(merged.merged, null);
  assert.deepEqual(merged.conflictFields, ['title', 'content', 'tags']);
  assert.equal(merged.lcaVersionId, 'v0');

  const conflict = rustSync.mergeContent({
    base: { versionId: 'v0', parents: [], title: '原题', content: '原文', answer: '原答', tags: [], deleted: false },
    local: { versionId: 'v1', parents: ['v0'], title: '左题', content: '原文', answer: '原答', tags: [], deleted: false },
    remote: { versionId: 'v2', parents: ['v0'], title: '右题', content: '原文', answer: '原答', tags: [], deleted: false },
  });
  assert.equal(conflict.status, 'conflict');
  assert.deepEqual(conflict.conflictFields, ['title']);

  const names = [
    'Kasaneri-快照-2026-12-01T00-00-00-000Z',
    'Kasaneri-快照-2026-12-10T00-00-00-000Z',
    'Kasaneri-快照-2026-12-25T00-00-00-000Z',
  ];
  assert.deepEqual(expiredSnapshots(names, 'Kasaneri-快照-2026-12-25T00-00-00-000Z', 10), [
    'Kasaneri-快照-2026-12-01T00-00-00-000Z',
    'Kasaneri-快照-2026-12-10T00-00-00-000Z',
  ]);
  assert.deepEqual(snapshotsToPrune(names, 2), ['Kasaneri-快照-2026-12-01T00-00-00-000Z']);
});

test('Stage 2c: Rust kn-sync .kn full backup -> inspect -> atomic Schema 48 import -> PC Repository interop', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-rs-sync-pkg-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const srcDir = path.join(root, 'src-lib');
  const dstDir = path.join(root, 'restored-lib');
  const trashDir = path.join(root, 'trash');
  const knFile = path.join(root, 'exports', 'full-backup.kn');

  const session = RustStorageSession.open(srcDir, true);
  const created = session.cardCreate({
    kind: 'cloze',
    parentId: 'folder:unfiled',
    title: '阶段2c统一备份包验证卡',
    content: '跨端共享Rust同步与备份引擎端到端往返验证',
    answer: '校验通过',
    priority: 9,
  });
  session.close();

  fs.mkdirSync(path.join(srcDir, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'assets', 'sample.bin'), Buffer.from('kasaneri-stage2c-asset'));

  const backup = rustSync.packKnBackup(srcDir, knFile, '统一备份库');
  assert.equal(backup.format, 'library-backup');
  assert.equal(backup.assetCount, 1);
  assert.ok(backup.bytes > 0);

  const inspect = rustSync.inspectKnPackage(knFile);
  assert.equal(inspect.valid, true);
  assert.equal(inspect.schemaVersion, 48);
  assert.equal(inspect.assetCount, 1);

  const imported = rustSync.importKnToV48(knFile, dstDir);
  assert.equal(imported.invariantsOk, true);
  assert.equal(imported.schemaVersion, 48);
  assert.equal(imported.assetsInstalled, 1);
  assert.equal(
    fs.readFileSync(path.join(dstDir, 'assets', 'sample.bin'), 'utf8'),
    'kasaneri-stage2c-asset',
  );

  // PC Repository 直接打开 Rust 导回的 Schema 48 目录，零迁移读取卡片
  const repo = new Repository(dstDir, trashDir);
  try {
    const node = repo.getNode(created.id);
    assert.ok(node);
    assert.equal(node.title, '阶段2c统一备份包验证卡');
    assert.equal(node.priority, 9);
  } finally {
    repo.close();
  }

  // Happy Eyeballs 并发地址竞速验证
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const port = server.address().port;
  const race = rustSync.raceAddresses(['127.0.0.1:1', `127.0.0.1:${port}`], {
    staggerMs: 20,
    probeMs: 500,
    budgetMs: 2000,
  });
  assert.equal(race.winner, `127.0.0.1:${port}`);
});

async function backupRoundTrip(t, transfer, checkIdentity) {
  const { openLibraryV48, StudyService, importAsset } = require('../dist/storage-test.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-rs-win-import-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const file = path.join(root, '整库.kn');
  const opId = '1234567890abcdef';
  const contentId = '12345678-1234-4567-8123-123456789abc';
  const attachment = path.join(root, '附件.png');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(attachment, bytes);
  const now = Date.now() - 86400000;
  const { repository: db } = await openLibraryV48(source, path.join(root, 'backup'), now);
  const history = (repo, id) => repo.query('SELECT event_id, rating FROM hist.review_log WHERE node_id=?').all(id);
  let card, asset, reviews;
  try {
    const study = await StudyService.create(db, () => now);
    const parentId = db.create({ kind: 'folder', title: '备份测试' }).node.id;
    await study.hierarchyChanged();
    asset = importAsset(db, attachment);
    card = db.create({ kind: 'cloze', parentId, title: '跨端备份', content: `![[asset:${asset.id}]]`, answer: '答案' }).node;
    study.register(card.id);
    study.setEnabled(card.id, true);
    study.start(null, 'cards');
    const { sessionId, item } = study.focus(card.id, 'cards');
    study.grade({ sessionId, token: item.token, revision: item.revision, rating: 3 });
    study.stop('cards');
    reviews = history(db, card.id);
    assert.equal(reviews.length, 1);
    assert.equal(reviews[0].event_id, item.token);
    assert.equal(reviews[0].rating, 3);
    if (checkIdentity) {
      db.setSetting('syncSettings', { enabled: true, startEnabled: true, peers: [] });
      db.setSetting('syncOpIndexId', opId);
      db.setSetting('syncContentIndexId', contentId);
      db.setSetting('settingsLocalDeviceId', contentId);
    }
  } finally {
    db.close();
  }

  const fingerprint = () => fs.readdirSync(source, { recursive: true }).sort().map(name => {
    const entry = path.join(source, name);
    return [name, fs.statSync(entry).isDirectory() ? null : createHash('sha256').update(fs.readFileSync(entry)).digest('hex')];
  });
  const before = fingerprint();
  try {
    const destination = await transfer(root, source, file);
    assert.notEqual(path.resolve(destination), path.resolve(source));
    for (const name of ['library.sqlite', 'history.sqlite']) assert.ok(fs.statSync(path.join(destination, name)).size > 0);
    const restored = new Repository(destination);
    try {
      if (checkIdentity) {
        assert.deepEqual(restored.getSetting('syncSettings'), { enabled: false, startEnabled: false, peers: [] });
        assert.equal(restored.getSetting('settingsLocalDeviceId'), null);
        const newOp = restored.getSetting('syncOpIndexId');
        const newContent = restored.getSetting('syncContentIndexId');
        assert.match(newOp, /^[a-f0-9]{16}$/);
        assert.match(newContent, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
        assert.notEqual(newOp, opId);
        assert.notEqual(newContent, contentId);
      }
      const node = restored.getNode(card.id);
      assert.equal(node.title, card.title);
      assert.equal(node.content, card.content);
      assert.equal(node.answer, card.answer);
      assert.deepEqual(history(restored, card.id), reviews);
      const registered = restored.getAsset(asset.id);
      assert.equal(registered.relativePath, asset.relativePath);
      assert.deepEqual(fs.readFileSync(path.join(destination, 'assets', registered.relativePath)), bytes);
    } finally {
      restored.close();
    }
  } finally {
    assert.deepEqual(fingerprint(), before, '打包及导入不得改变源库目录或文件内容');
  }
}

test('Rust packKnBackup -> Windows importLibraryAsNew 保留卡片、评分历史及登记附件，源库不变', async t => {
  const { importLibraryAsNew } = require('../dist/storage-test.cjs');
  await backupRoundTrip(t, async (root, source, file) => {
    const backup = rustSync.packKnBackup(source, file, '跨端备份');
    assert.equal(backup.assetCount, 1);
    const { created } = await importLibraryAsNew(path.join(root, 'state'), path.join(root, 'target'), file);
    const destination = path.join(created.path, 'library');
    return destination;
  }, false);
});

test('Windows writeBackupPackage -> Rust importKnToV48 独立身份、禁用同步并保留评分和附件', async t => {
  const { writeBackupPackage, extractLibraryPackage } = require('../dist/storage-test.cjs');
  await backupRoundTrip(t, async (root, source) => {
    const file = await writeBackupPackage(source, '跨端备份', root, () => {});
    const extracted = await extractLibraryPackage(file, false);
    try {
      const snapshot = path.dirname(extracted.libraryDir);
      const manifest = JSON.parse(fs.readFileSync(path.join(snapshot, 'manifest.json'), 'utf8'));
      const archives = path.join(snapshot, 'archives');
      assert.equal(manifest.retainedCount, 0);
      assert.equal(manifest.extraFiles, 0);
      assert.deepEqual(fs.existsSync(archives) ? fs.readdirSync(archives) : [], []);
    } finally {
      await extracted.cleanup();
    }
    const inspect = rustSync.inspectKnPackage(file);
    assert.equal(inspect.valid, true);
    assert.equal(inspect.schemaVersion, 48);
    assert.equal(inspect.assetCount, 1);
    const destination = path.join(root, 'rust-import');
    const imported = rustSync.importKnToV48(file, destination);
    assert.equal(imported.invariantsOk, true);
    assert.equal(imported.schemaVersion, 48);
    assert.equal(imported.assetsInstalled, 1);
    return destination;
  }, true);
});

test('Windows writeBackupPackage（含存档、保留快照、回收站附件与冲突）-> Rust inspect/import -> 再打包与原包一致', async t => {
  const {
    openLibraryV48, StudyService, importAsset, createArchive, saveBeforeRestore,
    writeBackupPackage, extractLibraryPackage,
  } = require('../dist/storage-test.cjs');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-rs-desktop-extras-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const library = path.join(root, 'source', 'library');
  const out = path.join(root, 'out');
  fs.mkdirSync(out, { recursive: true });
  const now = Date.now() - 3600000;
  const { repository: db } = await openLibraryV48(library, path.join(root, 'upgrade'), now);
  const attachment = path.join(root, '附件.png');
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
  fs.writeFileSync(attachment, bytes);
  try {
    const study = await StudyService.create(db, () => now);
    const parentId = db.create({ kind: 'folder', title: '灾备' }).node.id;
    await study.hierarchyChanged();
    const asset = importAsset(db, attachment);
    const card = db.create({ kind: 'cloze', parentId, title: '灾备卡', content: `![[asset:${asset.id}]]`, answer: '答案' }).node;
    study.register(card.id);
    study.setEnabled(card.id, true);
    study.start(null, 'cards');
    const { sessionId, item } = study.focus(card.id, 'cards');
    study.grade({ sessionId, token: item.token, revision: item.revision, rating: 3 });
    study.stop('cards');
    // 回收站附件与冲突记录（非冲突临时文件不应入包）。
    fs.writeFileSync(path.join(library, 'assets', 'spare.bin'), '仍然在回收站');
    db.registerAsset({ id: createHash('sha256').update('仍然在回收站').digest('hex'), relativePath: 'spare.bin', mime: 'application/octet-stream', size: Buffer.byteLength('仍然在回收站'), filename: 'spare.bin' });
    db.trashUnusedAssets();
    const conflicts = path.join(root, 'source', 'sync', 'conflicts');
    fs.mkdirSync(path.join(conflicts, 'resolved'), { recursive: true });
    fs.writeFileSync(path.join(conflicts, 'content-history.jsonl'), '{"title":"已裁决"}\n');
    fs.writeFileSync(path.join(conflicts, 'resolved', '20261227T000000Z_0123456789abcdef0123.json'), '{"ok":true}');
    fs.writeFileSync(path.join(conflicts, 'private.json'), '不随包带出');
    // 库内存档与保留快照。
    await createArchive(library, 'manual', undefined, undefined, now);
    await createArchive(library, 'daily', undefined, undefined, now + 1000);
    await saveBeforeRestore(library);
  } finally {
    db.close();
  }
  const file = await writeBackupPackage(library, '桌面灾备', out, () => {});
  const source = await extractLibraryPackage(file, false);
  let declared;
  try {
    const snapshot = path.dirname(source.libraryDir);
    declared = JSON.parse(fs.readFileSync(path.join(snapshot, 'manifest.json'), 'utf8'));
    assert.ok(declared.retainedCount >= 1, '桌面应导出至少一份保留快照');
    assert.ok(declared.extraFiles >= 3, '桌面应导出回收站与冲突记录');
    assert.equal(fs.existsSync(path.join(snapshot, 'archives')), true);
  } finally {
    await source.cleanup();
  }
  const inspect = rustSync.inspectKnPackage(file);
  assert.equal(inspect.valid, true);
  const destination = path.join(root, 'rust-import');
  const imported = rustSync.importKnToV48(file, destination);
  assert.equal(imported.invariantsOk, true);
  assert.equal(imported.assetsInstalled, 1);
  assert.ok(fs.readdirSync(path.join(destination, 'archives')).some(n => n.endsWith('.json')));
  assert.equal(fs.readdirSync(path.join(destination, 'pre-restore')).length, declared.retainedCount);
  assert.equal(fs.existsSync(path.join(destination, 'sync', 'conflicts', 'content-history.jsonl')), true);
  assert.equal(fs.existsSync(path.join(destination, 'sync', 'conflicts', 'private.json')), false);
  // 从导入目录用 Rust 再打包，三项清单字段与原桌面包完全一致，并仍能被桌面解包还原。
  const repacked = path.join(root, 'repacked.kn');
  rustSync.packKnBackup(destination, repacked, '桌面灾备');
  const again = await extractLibraryPackage(repacked, false);
  try {
    const snapshot = path.dirname(again.libraryDir);
    const manifest = JSON.parse(fs.readFileSync(path.join(snapshot, 'manifest.json'), 'utf8'));
    for (const key of ['archiveHash', 'retainedCount', 'extraFiles']) assert.equal(manifest[key], declared[key], key);
  } finally {
    await again.cleanup();
  }
});
