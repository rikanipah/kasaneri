const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createServer } = require('node:http');
const { once } = require('node:events');
const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { createSyncService, Repository } = require('../dist/storage-test.cjs');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function fixture(context) {
  const root = mkdtempSync(join(tmpdir(), 'kn-library-isolation-'));
  const databases = new Map(['default', 'second'].map(id => [id, new Repository(join(root, id))]));
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const handlers = new Map();
  const writes = [];
  const state = { id: 'default', peers: [], wait: async () => {} };
  writeFileSync(join(root, 'sync-last-ok.json'), JSON.stringify({ at: 123 }));
  const service = createSyncService({
    dataDir: root, stateDir: root, libraryId: () => state.id,
    isMainWindow: () => true, isDatabaseRunning: () => true, isEditingElsewhere: () => false,
    getVersion: () => 'test', writeLog: () => {}, waitForDatabase: () => state.wait(),
    call: async (action, payload) => {
      const db = databases.get(state.id);
      if (!db) throw Error('fixture unavailable');
      if (action === 'settingGet') {
        if (payload.key === 'syncSettings') return { startEnabled: true, port, peers: state.peers };
        return null;
      }
      if (action === 'syncApplyOps') {
        writes.push(state.id);
        db.setSetting('received', payload.ops);
        return { applied: payload.ops.length };
      }
      if (action === 'syncOpIndex') return state.id;
      if (action === 'syncOpsStreamMax') return 0;
      if (action === 'syncPendingCounts') return { dirty: 0, staged: 0, pending: 0 };
      if (action === 'syncContentGc') return { versions: 0 };
      return [];
    },
  });
  service.registerIpc({ handle: (key, fn) => handlers.set(key, fn) });
  context.after(async () => {
    await service.suspend();
    for (const db of databases.values()) db.close();
    rmSync(root, { recursive: true, force: true });
  });
  const invoke = key => handlers.get(key)({ sender: {} });
  const post = async (path, payload) => {
    const response = await fetch('http://127.0.0.1:' + port + path, {
      method: 'POST', body: JSON.stringify(payload), headers: { connection: 'close' },
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  return { root, state, service, databases, writes, post, invoke };
}

test('旧库入站请求在等待数据库后迟到，不得写到新库', { timeout: 10000 }, async context => {
  const { state, service, post, databases, writes } = await fixture(context);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  state.wait = () => { entered.resolve(); return resume.promise; };
  await service.loadSettings();
  const oldRequest = post('/sync/push', { ops: [{ id: 'old' }] }).catch(() => null);
  await entered.promise;
  await service.suspend();
  state.id = 'second';
  state.wait = async () => {};
  await service.loadSettings();
  resume.resolve();
  await oldRequest;
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(writes, []);
  await post('/sync/push', { ops: [{ id: 'new' }] });
  assert.deepEqual(databases.get('second').getSetting('received'), [{ id: 'new' }]);
  assert.equal(databases.get('default').getSetting('received'), null);
});

test('切库中止待返回的主动请求，隔离设备状态和磁盘冲突历史', { timeout: 10000 }, async context => {
  const { root, state, service, invoke, writes } = await fixture(context);
  const arrived = Promise.withResolvers();
  const remote = createServer((req, res) => { req.resume(); arrived.resolve(res); });
  const remotePort = await listen(remote);
  context.after(() => { remote.closeAllConnections(); remote.close(); });
  state.peers = [{ name: 'local', address: '127.0.0.1:' + remotePort }];
  mkdirSync(join(root, 'conflicts'), { recursive: true });
  writeFileSync(join(root, 'conflicts', 'content-history.jsonl'), JSON.stringify({ nodeId: 'A', at: 1 }));
  await service.loadSettings();
  const first = await invoke('sync:status');
  assert.equal(first.status.lastOk, 123);
  assert.equal((await invoke('sync:conflict-history')).content.length, 1);
  const pending = invoke('sync:now').catch(() => null);
  const reply = await arrived.promise;
  await service.suspend();
  state.id = 'second';
  state.peers = [];
  await service.loadSettings();
  reply.end(JSON.stringify({ deviceId: 'late' }));
  await pending;
  const second = await invoke('sync:status');
  assert.equal(second.deviceId, first.deviceId);
  assert.equal(second.status.lastOk, 0);
  assert.equal(second.status.running, false);
  assert.deepEqual(second.status.peers, []);
  assert.deepEqual((await invoke('sync:conflict-history')).content, []);
  assert.deepEqual(writes, []);
  await service.suspend();
  state.id = 'default';
  await service.loadSettings();
  assert.equal((await invoke('sync:conflict-history')).content[0].nodeId, 'A');
});

test('新库加载失败后恢复原监听，之前的请求即使回到原库也已失效', { timeout: 10000 }, async context => {
  const { state, service, post, writes } = await fixture(context);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  state.wait = () => { entered.resolve(); return resume.promise; };
  await service.loadSettings();
  const old = post('/sync/push', { ops: [{ id: 'expired' }] }).catch(() => null);
  await entered.promise;
  await service.suspend();
  state.id = 'unavailable';
  await assert.rejects(service.loadSettings(), /fixture unavailable/);
  await service.suspend();
  state.id = 'default';
  state.wait = async () => {};
  await service.loadSettings();
  resume.resolve();
  await old;
  await post('/sync/push', { ops: [{ id: 'fresh' }] });
  assert.deepEqual(writes, ['default']);
});
