const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir, hostname } = require('node:os');
const { join } = require('node:path');
const { createSyncService } = require('../dist/storage-test.cjs');

test('切库后只保留一份每日回收任务，旧库设备名与口令不会带入新库', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'kn-switch-sync-'));
  const timers = new Set();
  const originalSet = global.setInterval;
  const originalClear = global.clearInterval;
  context.mock.method(global, 'setInterval', (fn, delay, ...args) => {
    const timer = originalSet(fn, delay, ...args);
    if (delay === 86400000) timers.add(timer);
    return timer;
  });
  context.mock.method(global, 'clearInterval', timer => {
    timers.delete(timer);
    originalClear(timer);
  });
  let initial = true;
  const service = createSyncService({
    dataDir: dir, stateDir: dir, getVersion: () => 'test',
    waitForDatabase: async () => {}, isDatabaseRunning: () => true,
    isMainWindow: () => true, isEditingElsewhere: () => false, writeLog: () => {},
    call: async (action, payload) => {
      if (action === 'settingGet') {
        if (payload.key === 'syncSettings') return { startEnabled: false };
        if (initial && payload.key === 'syncDeviceName') return 'first-library';
        if (initial && payload.key === 'syncSecret') return { pass: Buffer.from('fixture').toString('base64') };
        return null;
      }
      if (action === 'syncContentGc') return { versions: 0 };
      if (action === 'syncPendingCounts') return { dirty: 0, staged: 0, pending: 0 };
      return [];
    },
  });
  const handlers = new Map();
  service.registerIpc({ handle: (key, fn) => handlers.set(key, fn) });
  const status = () => handlers.get('sync:status')({ sender: {} }, true);
  try {
    await service.loadSettings();
    assert.equal((await status()).hasPassphrase, true);
    assert.equal(timers.size, 1);
    await service.suspend();
    assert.equal(timers.size, 0);
    initial = false;
    await service.loadSettings();
    await service.loadSettings();
    assert.equal(timers.size, 1);
    assert.equal((await status()).hasPassphrase, false);
    assert.equal((await status()).deviceName, hostname());
  } finally {
    await service.suspend();
    rmSync(dir, { recursive: true, force: true });
  }
});
