const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const {
  Repository,
  DEFAULT_SETTINGS,
  SYNC_SETTING_KEYS,
  migrateNodePriorityV48,
  normalizeIncomingSetting,
  settingsHash,
} = require(resolve('dist/storage-test.cjs'));

const LOCAL_DEVICE = 'local-first-receive';
const PEER_DEVICE = 'peer-first-receive';
const BASE_TIME = 1_700_000_000_000;

function snapshot(key, value, updatedAt = BASE_TIME, deviceId = PEER_DEVICE, ancestors = []) {
  const normalized = normalizeIncomingSetting(key, value);
  return { key, value: normalized, valueHash: settingsHash(normalized), updatedAt, deviceId, ancestors };
}

function metaRows(db) {
  return db.query('SELECT key,updated_at,device_id,value_hash,ancestors FROM settings_meta ORDER BY key').all()
    .map(row => ({
      key: row.key,
      updatedAt: row.updated_at,
      deviceId: row.device_id,
      valueHash: row.value_hash,
      ancestors: JSON.parse(String(row.ancestors || '[]')),
    }))
    .sort((a, b) => a.key.localeCompare(b.key));
}

function expectedMeta(remote) {
  return remote.map(snap => ({
    key: snap.key,
    updatedAt: snap.updatedAt,
    deviceId: snap.deviceId,
    valueHash: snap.valueHash,
    ancestors: snap.ancestors,
  })).sort((a, b) => a.key.localeCompare(b.key));
}

function freshLibrary(t, name) {
  const root = mkdtempSync(join(tmpdir(), 'settings-first-receive-'));
  const path = join(root, name);
  const dbs = new Set();
  t.after(() => {
    for (const db of dbs) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const seed = new Repository(path);
  try {
    migrateNodePriorityV48(seed);
  } finally {
    seed.close();
  }
  const open = () => {
    const db = new Repository(path);
    db.localSettingsDeviceId(LOCAL_DEVICE);
    dbs.add(db);
    return db;
  };
  const close = db => {
    db.close();
    dbs.delete(db);
  };
  return { open, close };
}

test('本机无元数据首次接收 · 同值只记元数据', t => {
  const lib = freshLibrary(t, 'same');
  const db = lib.open();
  assert.equal(db.query('SELECT count(*) n FROM settings_meta').get().n, 0);
  assert.equal(db.getSetting('studySettings'), null);

  const remote = [
    snapshot('newPerDay', DEFAULT_SETTINGS.newPerDay, BASE_TIME, PEER_DEVICE, ['older-version']),
    snapshot('learningSteps', DEFAULT_SETTINGS.learningSteps, BASE_TIME, PEER_DEVICE),
  ];
  const untouched = ['dayStartHour', 'desiredRetention'];
  const result = db.receiveSyncedSettings(remote, 'peer', LOCAL_DEVICE);
  const meta = metaRows(db);

  assert.deepEqual(result, { applied: [], conflicts: [], skipped: 2, rejected: 0 });
  assert.deepEqual(meta, expectedMeta(remote));
  assert.equal(db.getSetting('studySettings'), null);
  assert.deepEqual(db.listSettingsConflicts(), []);
  assert.equal(db.getSetting('settingsLocalDeviceId'), LOCAL_DEVICE);
  lib.close(db);

  const reopened = lib.open();
  assert.deepEqual(metaRows(reopened), meta);
  assert.equal(reopened.getSetting('studySettings'), null);
  assert.deepEqual(reopened.listSettingsConflicts(), []);
  for (const key of [...remote.map(s => s.key), ...untouched])
    assert.equal(reopened.getSetting('studySettings')?.[key], undefined);
});

test('本机无元数据首次接收 · 默认值快进', t => {
  const lib = freshLibrary(t, 'fast-forward');
  const db = lib.open();
  assert.equal(db.query('SELECT count(*) n FROM settings_meta').get().n, 0);

  const remote = [
    snapshot('dayStartHour', 6, BASE_TIME, PEER_DEVICE, ['older-version']),
    snapshot('desiredRetention', 0.85, BASE_TIME + 1, PEER_DEVICE),
  ];
  const result = db.receiveSyncedSettings(remote, 'peer', LOCAL_DEVICE);
  const meta = metaRows(db);
  const stored = db.getSetting('studySettings');

  assert.deepEqual(result, { applied: ['dayStartHour', 'desiredRetention'], conflicts: [], skipped: 0, rejected: 0 });
  assert.deepEqual(meta, expectedMeta(remote));
  assert.deepEqual(stored.dayStartHour, 6);
  assert.deepEqual(stored.desiredRetention, 0.85);
  assert.equal(stored.newPerDay, DEFAULT_SETTINGS.newPerDay);
  assert.equal('learningSteps' in stored, true);
  assert.deepEqual(db.listSettingsConflicts(), []);
  assert.equal(db.getSetting('settingsLocalDeviceId'), LOCAL_DEVICE);
  lib.close(db);

  const reopened = lib.open();
  assert.deepEqual(metaRows(reopened), meta);
  const reopenedSettings = reopened.getSetting('studySettings');
  assert.deepEqual(reopenedSettings.dayStartHour, 6);
  assert.deepEqual(reopenedSettings.desiredRetention, 0.85);
  assert.equal(reopenedSettings.newPerDay, DEFAULT_SETTINGS.newPerDay);
  assert.equal('learningSteps' in reopenedSettings, true);
  assert.deepEqual(reopened.listSettingsConflicts(), []);
});

test('本机无元数据首次接收 · 非默认异值保存基线并产生冲突', t => {
  const lib = freshLibrary(t, 'conflict');
  const db = lib.open();
  assert.equal(db.query('SELECT count(*) n FROM settings_meta').get().n, 0);

  db.setSetting('studySettings', {
    ...DEFAULT_SETTINGS,
    desiredRetention: 0.82,
    fsrsVersion: 'FSRS-6',
  });
  const remote = snapshot('desiredRetention', 0.88, BASE_TIME, PEER_DEVICE, ['10:peer:' + settingsHash(0.9).slice(0, 16)]);
  const untouched = ['dayStartHour', 'newPerDay', 'learningSteps'];
  const result = db.receiveSyncedSettings([remote], 'peer', LOCAL_DEVICE);
  const meta = metaRows(db);

  assert.deepEqual(result.applied, []);
  assert.deepEqual(result.conflicts.map(c => c.key), ['desiredRetention']);
  assert.equal(result.skipped, 0);
  assert.equal(result.rejected, 0);
  assert.equal(db.getSetting('studySettings').desiredRetention, 0.82);
  assert.deepEqual(meta, [{
    key: 'desiredRetention',
    updatedAt: 1,
    deviceId: LOCAL_DEVICE,
    valueHash: settingsHash(0.82),
    ancestors: [],
  }]);

  const [conflict] = db.listSettingsConflicts().filter(c => c.key === 'desiredRetention');
  assert.equal(conflict.local.value, 0.82);
  assert.equal(conflict.local.updatedAt, 1);
  assert.equal(conflict.local.deviceId, LOCAL_DEVICE);
  assert.deepEqual(conflict.local.ancestors, []);
  assert.equal(conflict.remote.value, 0.88);
  assert.equal(conflict.remote.deviceId, PEER_DEVICE);
  assert.equal(conflict.peer, 'peer');
  assert.equal(db.getSetting('settingsLocalDeviceId'), LOCAL_DEVICE);
  for (const key of untouched) assert.deepEqual(db.getSetting('studySettings')[key], DEFAULT_SETTINGS[key]);
  lib.close(db);

  const reopened = lib.open();
  assert.deepEqual(metaRows(reopened), meta);
  assert.equal(reopened.getSetting('studySettings').desiredRetention, 0.82);
  const [reopenedConflict] = reopened.listSettingsConflicts().filter(c => c.key === 'desiredRetention');
  assert.equal(reopenedConflict.local.value, 0.82);
  assert.equal(reopenedConflict.remote.value, 0.88);
  assert.equal(reopenedConflict.peer, 'peer');
  for (const key of untouched)
    assert.deepEqual(reopened.getSetting('studySettings')[key], DEFAULT_SETTINGS[key]);
});

test('本机无元数据首次接收 · 仅 FSRS-6 同值只记元数据且不触碰未传键', t => {
  const lib = freshLibrary(t, 'scope');
  const db = lib.open();
  const remote = [
    snapshot('fsrsVersion', 'FSRS-6', BASE_TIME, PEER_DEVICE),
    snapshot('fsrsWeights', DEFAULT_SETTINGS.fsrsWeights, BASE_TIME, PEER_DEVICE),
  ];
  const result = db.receiveSyncedSettings(remote, 'peer', LOCAL_DEVICE);
  const meta = metaRows(db);

  assert.deepEqual(result, { applied: [], conflicts: [], skipped: 2, rejected: 0 });
  assert.deepEqual(meta, expectedMeta(remote));
  assert.equal(db.getSetting('studySettings'), null);
  assert.equal('dayStartHour' in (db.getSetting('studySettings') || {}), false);
  assert.ok(SYNC_SETTING_KEYS.includes('fsrsVersion') && SYNC_SETTING_KEYS.includes('fsrsWeights'));
  lib.close(db);

  const reopened = lib.open();
  assert.deepEqual(metaRows(reopened), meta);
  assert.equal(reopened.getSetting('studySettings'), null);
  assert.deepEqual(reopened.listSettingsConflicts(), []);
});

test('缺失 value 不得冒充合法默认值，显式 null 仍允许同步', t => {
  const db = freshLibrary(t, 'missing').open();
  const item = snapshot('newPerDay', null);
  const missing = snapshot('easyDays', DEFAULT_SETTINGS.easyDays);
  delete missing.value;
  assert.equal(db.receiveSyncedSettings([missing], 'peer', LOCAL_DEVICE).rejected, 1);
  assert.deepEqual(metaRows(db), []);
  assert.equal(db.receiveSyncedSettings([item], 'peer', LOCAL_DEVICE).skipped, 1);
  assert.deepEqual(metaRows(db), expectedMeta([item]));
});
