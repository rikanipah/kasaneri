/** Isolated loopback peers exercise the same device IPC as the desktop sync window. */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { createServer } = require('node:net');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createSyncService, createSyncHttpServer, createSyncRequestVerifier, deviceProof } = require('../dist/storage-test.cjs');

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-device-test-'));
  const pass = randomUUID();
  const handlers = new Map();
  const peers = [];
  const services = [];
  const servers = [];
  const calls = [];
  const noop = () => {};
  const call = async (action, payload) => {
    if (action === 'settingGet') {
      if (payload.key === 'syncSettings') return { startEnabled: true, port, peers };
      if (payload.key === 'syncSecret') return { pass: Buffer.from(pass).toString('base64') };
      return null;
    }
    if (action === 'syncPendingCounts') return { dirty: 0, staged: 0, pending: 0 };
    if (action === 'syncReplayPending' || action === 'syncSettingsReceive') return { applied: [], conflicts: [] };
    if (action === 'syncIdsAll') return payload?.digestOnly ? 'empty-digest' : { ids: [] };
    if (action === 'syncContentGc') return { versions: 0 };
    return [];
  };
  const probe = createServer();
  const port = await listen(probe);
  await new Promise(resolve => probe.close(resolve));
  const verify = createSyncRequestVerifier(':memory:');
  const remote = async (deviceId = randomUUID(), opts = {}) => {
    const mode = opts.mode ?? 'auto-accept';
    const received = [];
    const server = createSyncHttpServer({
      contentSync: false, passphrase: () => pass, verify, waitForDatabase: async () => {},
      call, getVersion: () => 'test', deviceId, promoteLegacyDecisions: async () => {},
      writeConflicts: async () => {}, peerSeen: info => calls.push(info), onError: noop,
      pairRequest: payload => {
        received.push(payload);
        if (mode === 'auto-accept' && payload.requestId) {
          return {
            ok: true,
            accepted: true,
            requestId: payload.requestId,
            proof: deviceProof(pass, payload.requestId, deviceId),
          };
        }
        return { ok: true };
      },
    });
    servers.push(server);
    return { name: 'Peer', deviceId, addresses: ['127.0.0.1:' + await listen(server)], received };
  };
  const start = async () => {
    const service = createSyncService({
      dataDir: root, stateDir: root, call, contentSync: false, getVersion: () => 'test',
      isMainWindow: sender => sender === 'main', isSyncWindow: sender => sender === 'manager',
      isDatabaseRunning: () => true, waitForDatabase: async () => {}, isEditingElsewhere: () => false,
      writeLog: noop,
    });
    services.push(service);
    service.registerIpc({ handle: (key, fn) => handlers.set(key, fn) });
    await service.loadSettings();
    service.stopDiscovery();
    return service;
  };
  t.after(async () => {
    for (const service of services) await service.suspend();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
    verify.close?.();
    rmSync(root, { recursive: true, force: true });
  });
  const command = (action, input = {}, sender = 'manager') => handlers.get('sync:devices')({ sender }, { action, ...input });
  const sync = async () => (await handlers.get('sync:now')({ sender: 'main' })).status;
  return { start, remote, command, sync, peers, calls, root };
}

test('pairing checks the confirmed ID, validates every reachable address and does not grant sharing', async t => {
  const { start, remote, command, sync, calls, root } = await fixture(t);
  await start();
  const first = await remote();
  const second = await remote();
  await assert.rejects(command('list', {}, 'main'));
  await assert.rejects(command('add', { device: { ...first, deviceId: randomUUID() } }));
  await assert.rejects(command('add', { device: { ...first, addresses: [...first.addresses, ...second.addresses] } }));
  assert.deepEqual((await command('list')).paired, []);
  const alternate = await remote(first.deviceId);
  const paired = await command('add', { device: { ...first, addresses: [...first.addresses, ...alternate.addresses] } });
  assert.equal(paired.paired[0].addresses.length, 2);
  assert.equal(paired.paired[0].deviceId, first.deviceId);
  await assert.rejects(command('add', { device: first }));
  const sameName = await command('add', { device: second });
  assert.equal(sameName.paired.length, 2);
  assert.equal((await sync()).okPeers, 0);
  assert.equal(calls.length, 0);
  const book = JSON.parse(readFileSync(join(root, 'sync-devices.json'), 'utf8'));
  assert.equal(book.devices.length, 2);
});

test('legacy peers still sync; a registered peer pauses, resumes, moves and remains removed across restart', async t => {
  const { start, remote, command, sync, peers, calls } = await fixture(t);
  const first = await remote();
  const other = await remote(first.deviceId);
  const legacyAlternate = await remote(first.deviceId);
  peers.push({ name: first.name, address: first.addresses[0] }, { name: first.name, address: legacyAlternate.addresses[0] });
  const service = await start();
  assert.equal((await sync()).okPeers, 1);
  const deviceId = first.deviceId;
  await command('add', { device: first });
  await command('pause', { deviceId });
  const count = calls.length;
  assert.equal((await sync()).okPeers, 0);
  assert.equal(calls.length, count);
  await assert.rejects(command('verify', { deviceId }));
  const edit = await command('edit', { device: { ...other, name: 'Moved', addresses: [other.addresses[0], first.addresses[0]] } });
  assert.equal(edit.paired[0].paused, true);
  assert.equal(edit.paired[0].name, 'Moved');
  assert.equal((await command('resume', { deviceId })).paired[0].paused, false);
  await command('verify', { deviceId });
  peers.splice(0, peers.length, { name: 'Moved', address: other.addresses[0] });
  const moved = await sync();
  assert.equal(moved.okPeers, 1);
  assert.ok(moved.peers.some(peer => peer.ok && peer.address === other.addresses[0]));
  await service.suspend();
  const reopened = await start();
  assert.equal((await command('list')).paired[0].name, 'Moved');
  await command('remove', { deviceId });
  await reopened.suspend();
  // 移除设备时同步释放旧地址 pin；清空旧地址配置并重启后不再触发同步。
  peers.length = 0;
  await start();
  assert.deepEqual((await command('list')).paired, []);
  const removedCount = calls.length;
  const removed = await sync();
  assert.equal(removed.okPeers, 0);
  assert.equal(removed.failedPeers, 0);
  assert.equal(calls.length, removedCount);
});

test('bidirectional pairing distinguishes delivery from consent and rejects forged receipts', async t => {
  const { start, remote, command, root } = await fixture(t);
  await start();
  const pendingPeer = await remote(randomUUID(), { mode: 'pending' });
  const afterAdd = await command('add', {
    device: { name: 'Tablet', deviceId: pendingPeer.deviceId, addresses: pendingPeer.addresses },
  });
  assert.equal(afterAdd.paired.length, 0);
  assert.equal(afterAdd.outgoing.length, 1);
  assert.equal(afterAdd.outgoing[0].deviceId, pendingPeer.deviceId);
  assert.equal(pendingPeer.received.length, 1);
  assert.equal(pendingPeer.received[0].decision, 'request');
  assert.ok(pendingPeer.received[0].requestId);
  await assert.rejects(
    command('add', { device: { name: 'Tablet', deviceId: pendingPeer.deviceId, addresses: pendingPeer.addresses } }),
  );
  const cancelled = await command('cancel-request', { deviceId: pendingPeer.deviceId });
  assert.equal(cancelled.paired.length, 0);
  assert.equal(cancelled.outgoing.length, 0);
  assert.equal(pendingPeer.received.at(-1).decision, 'cancelled');
  assert.equal(pendingPeer.received.at(-1).requestId, pendingPeer.received[0].requestId);
  const diskExists = (() => {
    try {
      return JSON.parse(readFileSync(join(root, 'sync-devices.json'), 'utf8')).devices.length;
    } catch {
      return 0;
    }
  })();
  assert.equal(diskExists, 0);
});
