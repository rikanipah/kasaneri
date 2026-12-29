const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createSyncService } = require('../dist/storage-test.cjs');

test('设备级配置首次由旧库初始化，切库与重启沿用本机配置并保留本库 peers 和暂停，sync:configure 成功后更新', async t => {
  const root = mkdtempSync(join(tmpdir(), 'kn-device-profile-'));
  const network = [];
  for (const [target, method] of [
    [globalThis, 'fetch'],
    [require('node:net').Server.prototype, 'listen'],
    [require('node:net').Socket.prototype, 'connect'],
    [require('node:dgram'), 'createSocket'],
    [require('node:dns'), 'lookup'],
    [require('node:dns').promises, 'lookup'],
    [require('node:http'), 'request'],
    [require('node:https'), 'request'],
  ])
    t.mock.method(target, method, () => {
      network.push(method);
      throw Error('禁止真实联网：' + method);
    });
  t.mock.method(require('node:os'), 'networkInterfaces', () => ({}));

  const libraries = {
    first: {
      settings: {
        startEnabled: false,
        port: 39001,
        peers: [{ name: 'first-peer', address: '127.0.0.1:39011' }],
      },
      name: 'first-library',
      passphrase: 'first-pass',
    },
    second: {
      settings: {
        startEnabled: false,
        port: 39002,
        peers: [{ name: 'second-peer', address: '127.0.0.1:39012' }],
      },
      name: 'second-library',
      passphrase: 'second-pass',
    },
  };
  let activeId = 'first';
  const profileWrites = [];
  const saved = [];
  let rejectSave = false;
  const profile = {
    value: undefined,
    read() {
      return this.value ? { ...this.value } : undefined;
    },
    write(value) {
      this.value = { ...value };
      profileWrites.push({ ...value });
    },
  };
  const call = async (action, payload) => {
    const library = libraries[activeId];
    if (action === 'settingGet') {
      if (payload.key === 'syncSettings') return structuredClone(library.settings);
      if (payload.key === 'syncDeviceName') return library.name;
      if (payload.key === 'syncSecret') {
        return { pass: Buffer.from(library.passphrase, 'utf8').toString('base64') };
      }
      return null;
    }
    if (action === 'syncSaveSettings') {
      if (rejectSave) throw Error('synthetic write error');
      saved.push({ libraryId: activeId, payload: structuredClone(payload) });
      library.settings = structuredClone(payload.config);
      library.name = payload.name;
      library.passphrase = Buffer.from(payload.secret.pass, 'base64').toString('utf8');
      return undefined;
    }
    if (action === 'syncContentGc') return { versions: 0 };
    if (action === 'syncPendingCounts') return { dirty: 0, staged: 0, pending: 0 };
    if (action === 'syncSettingsConflicts') return [];
    if (action === 'syncConflictRecords') return [];
    if (action === 'syncConflictResolutions') return {};
    return [];
  };

  const mainSender = { id: 'main' };
  const syncSender = { id: 'sync-window' };
  const services = [];
  const startService = async () => {
    const handlers = new Map();
    const service = createSyncService({
      dataDir: root,
      stateDir: root,
      getVersion: () => 'test',
      waitForDatabase: async () => {},
      isDatabaseRunning: () => true,
      isMainWindow: sender => sender === mainSender,
      isSyncWindow: sender => sender === syncSender,
      isEditingElsewhere: () => false,
      writeLog: () => {},
      deviceProfile: profile,
      call,
    });
    service.registerIpc({ handle: (key, fn) => handlers.set(key, fn) });
    services.push(service);
    await service.loadSettings();
    return {
      service,
      status: () => handlers.get('sync:status')({ sender: mainSender }, true),
      configuration: () => handlers.get('sync:configuration')({ sender: syncSender }),
      configure: payload => handlers.get('sync:configure')({ sender: mainSender }, payload),
    };
  };

  try {
    let current = await startService();
    assert.deepEqual(profileWrites, [{ name: 'first-library', port: 39001, passphrase: 'first-pass' }]);
    let snapshot = await current.status();
    assert.equal(snapshot.deviceName, 'first-library');
    assert.equal(snapshot.hasPassphrase, true);
    assert.equal(snapshot.port, 39001);
    assert.deepEqual(snapshot.config.peers, [{ name: 'first-peer', address: '127.0.0.1:39011' }]);
    assert.equal(snapshot.config.enabled, false);
    assert.equal(snapshot.config.startEnabled, false);
    let configuration = await current.configuration();
    assert.equal(configuration.deviceName, 'first-library');
    assert.equal(configuration.passphrase, 'first-pass');
    assert.equal(configuration.port, 39001);

    await current.service.suspend();
    activeId = 'second';
    await current.service.loadSettings();
    assert.equal(profileWrites.length, 1);
    snapshot = await current.status();
    assert.equal(snapshot.deviceName, 'first-library');
    assert.equal(snapshot.hasPassphrase, true);
    assert.equal(snapshot.port, 39001);
    assert.deepEqual(snapshot.config.peers, [{ name: 'second-peer', address: '127.0.0.1:39012' }]);
    assert.equal(snapshot.config.enabled, false);
    assert.equal(snapshot.config.startEnabled, false);
    configuration = await current.configuration();
    assert.equal(configuration.deviceName, 'first-library');
    assert.equal(configuration.passphrase, 'first-pass');
    assert.equal(configuration.port, 39001);

    await current.service.suspend();
    current = await startService();
    assert.equal(profileWrites.length, 1);
    snapshot = await current.status();
    assert.equal(snapshot.deviceName, 'first-library');
    assert.equal(snapshot.hasPassphrase, true);
    assert.equal(snapshot.port, 39001);
    assert.deepEqual(snapshot.config.peers, [{ name: 'second-peer', address: '127.0.0.1:39012' }]);
    assert.equal(snapshot.config.enabled, false);
    assert.equal(snapshot.config.startEnabled, false);
    assert.equal((await current.configuration()).passphrase, 'first-pass');

    const configured = await current.configure({
      name: 'device-global',
      port: 39050,
      passphrase: 'device-secret',
      enabled: false,
      startEnabled: false,
    });
    assert.equal(configured.deviceName, 'device-global');
    assert.equal(configured.hasPassphrase, true);
    assert.equal(configured.port, 39050);
    assert.equal(profileWrites.length, 2);
    assert.deepEqual(profile.value, { name: 'device-global', port: 39050, passphrase: 'device-secret' });
    assert.equal(saved.length, 1);
    assert.equal(saved[0].libraryId, 'second');
    assert.equal(saved[0].payload.name, 'device-global');
    assert.equal(saved[0].payload.secret.pass, '', '不得将设备口令复制进另一库');
    assert.deepEqual(saved[0].payload.config.peers, [{ name: 'second-peer', address: '127.0.0.1:39012' }]);
    assert.equal(saved[0].payload.config.enabled, false);
    assert.equal(saved[0].payload.config.startEnabled, false);
    configuration = await current.configuration();
    assert.equal(configuration.deviceName, 'device-global');
    assert.equal(configuration.passphrase, 'device-secret');
    assert.equal(configuration.port, 39050);

    await current.service.suspend();
    activeId = 'first';
    await current.service.loadSettings();
    assert.equal(profileWrites.length, 2);
    snapshot = await current.status();
    assert.equal(snapshot.deviceName, 'device-global');
    assert.equal(snapshot.hasPassphrase, true);
    assert.equal(snapshot.port, 39050);
    assert.deepEqual(snapshot.config.peers, [{ name: 'first-peer', address: '127.0.0.1:39011' }]);
    assert.equal(snapshot.config.enabled, false);
    assert.equal(snapshot.config.startEnabled, false);
    configuration = await current.configuration();
    assert.equal(configuration.deviceName, 'device-global');
    assert.equal(configuration.passphrase, 'device-secret');
    assert.equal(configuration.port, 39050);
    rejectSave = true;
    await assert.rejects(current.configure({ name:'failed', port:39051, passphrase:'uncommitted' }), /synthetic write error/);
    assert.deepEqual(profile.value, { name:'device-global', port:39050, passphrase:'device-secret' });
    assert.equal((await current.configuration()).passphrase, 'device-secret');
    assert.equal((await current.status()).port, 39050);
  } finally {
    for (const service of services) {
      try {
        await service.suspend();
      } catch {}
    }
    rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual(network, []);
});
