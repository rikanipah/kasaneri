const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  ContentJournal,
  Repository,
  createSyncHttpServer,
  createSyncRequestVerifier,
  makeContentVersion,
  pullContentVersions,
  syncPeerPost,
} = require('../dist/storage-test.cjs');

// 目录必须是导入列表首项；卡片优先度用合法整数，避免不同优先度刻度下夹具漂移。
const deck = { id: '10', parentId: null, sourceId: null, kind: 'folder', title: '牌组', content: '', answer: '', anchor: null, position: 0 };
const content = { kind: 'cloze', parentId: '10', sourceId: null, title: '条目', content: '原题', answer: '原答案', anchor: null, position: 1, priority: 5 };
const card = { id: '1000', ...content };

function openLibrary(root, name, deviceName) {
  const db = new Repository(join(root, name));
  if (deviceName !== undefined) db.setSetting('syncDeviceName', deviceName);
  db.importData([deck, card], 'content-origin-fixture');
  return { db, journal: new ContentJournal(db) };
}

// 先关库再删临时目录，避免 Windows 上库文件仍被占用。
function fixture(t, prefix) {
  const root = mkdtempSync(join(tmpdir(), prefix));
  const libs = [];
  t.after(() => {
    for (const db of libs.splice(0).reverse()) db.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return (name, deviceName) => {
    const lib = openLibrary(root, name, deviceName);
    libs.push(lib.db);
    return lib;
  };
}

// 仅提供拉取所需的处理动作；服务端只读取源日志，接收动作只写入目标日志。
function serve(journal) {
  return async (action, payload = {}) => {
    switch (action) {
      case 'syncContentList':
        return payload.since !== undefined
          ? { ...journal.listSince(payload.since), indexId: journal.indexId() }
          : journal.listVersionIds(payload.after ?? null);
      case 'syncContentPeerSeq':
        return journal.peerSeq(String(payload.deviceId || ''), String(payload.indexId || ''));
      case 'syncContentPeerSeqSave':
        journal.savePeerSeq(payload.deviceId, payload.indexId, payload.seq);
        return true;
      case 'syncContentMissing':
        return journal.missingVersionIds(payload.ids);
      case 'syncContentRead':
        return journal.readVersions(payload.ids);
      case 'syncContentReceive':
        journal.receive(payload.versions);
        return true;
      case 'syncContentApply':
        return { applied: 0, merged: 0, conflicts: 0, pending: 0, missingAssets: [] };
      case 'syncContentAcknowledge':
        return journal.acknowledge(payload.deviceId, payload.indexId, payload.seq);
      default:
        throw Error('unexpected action ' + action);
    }
  };
}

async function pull(source, target, targetId) {
  const server = createSyncHttpServer({
    contentSync: true,
    passphrase: () => 'content-origin-secret',
    verify: createSyncRequestVerifier(':memory:'),
    waitForDatabase: async () => {},
    call: serve(source),
    getVersion: () => 'test',
    deviceId: 'source-device',
    async promoteLegacyDecisions() {},
    async writeConflicts() {},
    onError(error) {
      throw error;
    },
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const post = syncPeerPost('127.0.0.1:' + server.address().port, 'content-origin-secret');
    return await pullContentVersions(post, serve(target), false, targetId, targetId);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
}

function rawValue(db, versionId) {
  return String(db.query('SELECT value FROM sync_content_versions WHERE version_id=?').get(versionId).value);
}

function insertLegacyRow(db, version) {
  const seq = Number(db.getSetting('syncContentSequence') || 0) + 1;
  db.query('INSERT INTO sync_content_versions(version_id,node_id,parents,value,created_at,seq) VALUES(?,?,?,?,?,?)').run(
    version.id,
    version.nodeId,
    JSON.stringify(version.parents),
    JSON.stringify(version.value),
    version.createdAt ?? Date.now(),
    seq,
  );
  db.setSetting('syncContentSequence', seq);
}

test('原设备名随版本传递与转传保留，版本 ID 不变且正文不混入附带字段', async t => {
  const open = fixture(t, 'kn-content-origin-');
  const pc = open('pc', '书房 PC');
  const tablet = open('tablet', '平板 B');
  const phone = open('phone', '手机 C');
  for (const side of [pc, tablet, phone]) side.journal.captureDirty();

  pc.db.rename(card.id, '书房改名');
  const [created] = pc.journal.captureDirty();
  assert.equal(created.originDeviceName, '书房 PC');
  assert.equal(created.id, makeContentVersion(created.nodeId, created.parents, created.value, created.createdAt).id);

  const first = await pull(pc.journal, tablet.journal, 'tablet-device');
  assert.equal(first.conflicts, 0);
  assert.equal(first.received, 1);
  const [onTablet] = tablet.journal.readVersions([created.id]);
  assert.equal(onTablet.id, created.id);
  assert.equal(onTablet.originDeviceName, '书房 PC');
  assert.equal(Object.hasOwn(onTablet.value, 'originDeviceName'), false);
  assert.deepEqual(onTablet.value, created.value);

  const second = await pull(tablet.journal, phone.journal, 'phone-device');
  assert.equal(second.received, 1);
  const [onPhone] = phone.journal.readVersions([created.id]);
  assert.equal(onPhone.id, created.id);
  assert.equal(onPhone.originDeviceName, '书房 PC', '转传后仍是原设备名，不改成中间设备');
  assert.equal(Object.hasOwn(onPhone.value, 'originDeviceName'), false);
});

test('冲突候选版本各自保留原设备名', t => {
  const open = fixture(t, 'kn-content-origin-conflict-');
  const local = open('local', '书房 PC');
  const base = makeContentVersion(card.id, [], content);
  const left = makeContentVersion(card.id, [base.id], { ...base.value, content: '本地改题' });
  const right = makeContentVersion(card.id, [base.id], { ...base.value, content: '对端改题' });
  local.journal.receive([
    { ...base, originDeviceName: '书房 PC' },
    { ...left, originDeviceName: '书房 PC' },
    { ...right, originDeviceName: '平板 B' },
  ]);
  const [conflict] = local.journal.listConflicts();
  assert.equal(conflict.kind, 'content');
  const origins = Object.fromEntries(conflict.versions.map(version => [version.id, version.originDeviceName]));
  assert.deepEqual(origins, { [left.id]: '书房 PC', [right.id]: '平板 B' });
});

test('旧记录与路径样式设备名保持未知，不伪造来源也不泄露本机路径', t => {
  const open = fixture(t, 'kn-content-origin-legacy-');
  const legacy = open('legacy', 'C:\\Users\\alice\\kasaneri\\library');
  const original = makeContentVersion(card.id, [], content);
  insertLegacyRow(legacy.db, original);
  const [read] = legacy.journal.readVersions([original.id]);
  assert.equal(read.id, original.id);
  assert.equal(read.originDeviceName, undefined);
  assert.equal(Object.hasOwn(read, 'originDeviceName'), false);

  const captured = legacy.journal.captureDirty().find(version => version.nodeId === card.id);
  assert.ok(captured, '卡片应已捕获版本');
  assert.equal(captured.originDeviceName, undefined, '路径样式设备名不随版本传播');
  assert.equal(rawValue(legacy.db, captured.id).includes('alice'), false);

  const spoof = makeContentVersion(card.id, [captured.id], { ...content, content: '对端版本' });
  const sibling = makeContentVersion(card.id, [captured.id], { ...content, answer: '另一版本' });
  legacy.journal.receive([
    { ...spoof, originDeviceName: '\\\\nas\\share\\secret' },
    { ...sibling, originDeviceName: '  平板 B  ' },
  ]);
  assert.equal(legacy.journal.readVersions([spoof.id])[0].originDeviceName, undefined);
  assert.equal(legacy.journal.readVersions([sibling.id])[0].originDeviceName, '平板 B');
  const trimmed = legacy.journal.listConflicts().flatMap(item => item.versions).find(version => version.id === sibling.id);
  assert.equal(trimmed.originDeviceName, '平板 B');
});
