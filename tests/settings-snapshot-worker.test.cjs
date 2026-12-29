/** 整套快照的桌面 Worker 入口不改变旧协议，不生成缺失的键级版本。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Worker } = require('node:worker_threads');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { DatabaseClient, Repository, settingsHash } = require('../dist/storage-test.cjs');

test('全局整套预览区分来源与键作者，不补写版本或设备身份', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-global-preview-'));
  const libraryDir = join(root, 'library');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const client = new DatabaseClient(new Worker(join(__dirname, '../dist/worker.cjs'), {
    workerData: { libraryDir, trashDir: join(root, 'trash'), contentSync: true },
  }), () => {});
  try {
    await client.ready;
    const db = new Repository(libraryDir);
    try {
      const read = () => client.request('syncSettingsExport', { deviceId: 'here', complete: true });
      const state = () => [db.getSetting('settingsLocalDeviceId'), db.query('SELECT * FROM settings_meta').all()];
      const before = state();
      const snapshot = await read();
      assert.deepEqual(state(), before);
      assert.equal(snapshot.schema, 1);
      assert.equal(snapshot.sourceDeviceId, 'here');
      assert.equal(Object.keys(snapshot.values).length, 43);
      assert.equal(snapshot.values.fsrsVersion, 'FSRS-6');
      assert.deepEqual(snapshot.versions, []);
      assert.deepEqual(await client.request('syncSettingsExport', { deviceId: 'here' }), []);
      await assert.rejects(client.request('syncSettingsExport', { complete: true }));
      const item = { key: 'newPerDay', value: 13, deviceId: 'author', updatedAt: 42, valueHash: settingsHash(13), ancestors: [] };
      await client.request('syncSettingsReceive', { snapshots: [item], deviceId: 'here', peer: 'peer' });
      const updated = await read();
      assert.equal(updated.sourceDeviceId, 'here');
      assert.equal(updated.values.newPerDay, 13);
      assert.equal(updated.versions.find(row => row.key === item.key).deviceId, 'author');
      assert.notEqual(updated.version, snapshot.version);
      assert.deepEqual(await read(), updated);
    } finally { db.close(); }
  } finally { await client.close(); }
});
