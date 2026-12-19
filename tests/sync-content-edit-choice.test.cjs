const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  Repository, ContentJournal, makeContentVersion, exportLibraryPackage, extractLibraryPackage,
  importLibraryAsNew, resolveLibraryPaths, writeSnapshot, validateSnapshot,
} = require('../dist/storage-test.cjs');

const key = id => 'syncContentEditChoice:' + id;

function fixture(t, count = 2) {
  const root = mkdtempSync(join(tmpdir(), 'kn-edit-choice-'));
  const source = join(root, 'source');
  const db = new Repository(source);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const parentId = db.create({ kind: 'folder', title: '文件夹' }).node.id;
  const id = db.create({ kind: 'topic', title: '初始卡', parentId }).node.id;
  const journal = new ContentJournal(db);
  const original = journal.captureDirty().find(v => v.nodeId === id);
  const deletion = makeContentVersion(id, [original.id], null, Date.now());
  let prior = original;
  const edits = [];
  for (let i = 0; i < count; i++) {
    prior = makeContentVersion(id, [prior.id], { ...original.value, title: '改名' + i });
    edits.push(prior);
  }
  journal.receive([deletion, ...edits]);
  const merged = journal.choose(id, [deletion.id, prior.id], prior.id);
  assert.equal(journal.apply(id).status, 'applied');
  assert.equal(db.getSetting(key(id)).headId, merged.id);
  return { root, source, db, id, journal, deletion, merged };
}

test('跨页多档选择每批最多读 200 个版本，重复核对不逐档查库', t => {
  const { journal, deletion, merged } = fixture(t, 225);
  const before = journal.readVersions.bind(journal);
  const reads = [];
  journal.readVersions = ids => {
    reads.push(ids.length);
    return before(ids);
  };
  for (let i = 0; i < 2; i++) {
    reads.length = 0;
    const { receipt } = journal.receiveDeletion(deletion, false);
    assert.equal(receipt.status, 'applied');
    assert.equal(receipt.headId, merged.id);
    assert.deepEqual(reads.filter(n => n > 1), [200, 25]);
    assert.ok(reads.length < 10);
  }
});

test('资料库包及导入快照不继承本机多档裁决，原件、相似键和无关设置保持原样', async t => {
  const { root, source, db, id, merged, deletion } = fixture(t);
  const similar = 'syncContentEditChoices:' + id;
  db.setSetting(similar, '保留');
  const check = dir => {
    const copy = new Repository(dir);
    try {
      assert.equal(copy.getSetting(key(id)), null);
      assert.equal(copy.getSetting(similar), '保留');
      const { receipt, editMirrorId } = new ContentJournal(copy).receiveDeletion(deletion, false);
      assert.equal(receipt.status, 'conflict');
      assert.equal(receipt.headId, null);
      assert.equal(editMirrorId, merged.id);
    } finally { copy.close(); }
  };
  for (const include of [true, false]) {
    const pkg = await exportLibraryPackage(source, '示例', join(root, include + '.kasaneri'), undefined, include);
    const unpacked = await extractLibraryPackage(pkg);
    try { check(unpacked.libraryDir); } finally { await unpacked.cleanup(); }
  }
  const snapshot = await writeSnapshot(source, join(root, 'backup'));
  const data = join(root, 'data');
  const { created } = await importLibraryAsNew(join(root, 'state'), data, snapshot, 'ImportedSample');
  check(resolveLibraryPaths(data, created).libraryDir);
  await validateSnapshot(snapshot);
  assert.equal(db.getSetting(key(id)).headId, merged.id);
  assert.equal(db.getSetting(similar), '保留');
});

test('彻底删除或回收孤儿历史仅清理对应卡片的多档选择', t => {
  const { db, id, journal } = fixture(t);
  const other = db.create({ kind: 'topic', title: '保留卡', parentId: db.getNode(id).parentId }).node.id;
  db.setSetting(key(other), '保留');
  db.remove(id);
  assert.ok(db.getSetting(key(id)));
  db.trashPurge(id);
  assert.equal(db.getSetting(key(id)), null);
  assert.equal(db.getSetting(key(other)), '保留');
  db.setSetting(key(id), '旧版遗留');
  assert.ok(journal.acknowledge('peer', journal.indexId(), db.getSetting('syncContentSequence')));
  assert.equal(journal.collectGarbage({ olderThanMs: 0, requiredPeerIds: ['peer'] }).nodes, 1);
  assert.equal(db.getSetting(key(id)), null);
  assert.equal(db.getSetting(key(other)), '保留');
});
