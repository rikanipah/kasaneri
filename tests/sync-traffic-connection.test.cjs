/** 验证速率只统计传输路径且无样本显示—，探测失败不覆盖 10 分钟内的成功握手。 */
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { resolve, join, dirname, basename } = require('node:path');
const { once } = require('node:events');
const { buildSync } = require('esbuild');

const temp = mkdtempSync(join(tmpdir(), 'kn-sync-traffic-connection-'));
after(() => {
  assert.equal(dirname(resolve(temp)), resolve(tmpdir()));
  assert.match(basename(temp), /^kn-sync-traffic-connection-/);
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});
function bundle(name, source) {
  const outfile = join(temp, name + '.cjs');
  buildSync({
    stdin: { contents: source, resolveDir: resolve(__dirname, '../src'), loader: 'ts' },
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    bundle: true,
    outfile,
  });
  return require(outfile);
}

const traffic = bundle('traffic', "export * from './sync/auth-transport/traffic';");
const endpoints = bundle('traffic-endpoints', "export * from './sync/auth-transport';");
const client = bundle('traffic-client', "export { syncPeerPost } from './sync/auth-transport/peers';");
const ui = bundle(
  'connection-ui',
  `export * from './ui/preferences/sync-overview/model';
   export { connectionProbes } from './ui/preferences/sync-overview/probes';
   export { trafficText } from './ui/preferences/sync-overview/device-logs';`,
);

test('无样本显示占位符，有样本才显示方向速率，过期后不折零', () => {
  let now = 100;
  const meter = traffic.createTrafficMeter(() => now);
  assert.deepEqual(meter.read(), { down: null, up: null });
  assert.deepEqual(meter.read('a'), { down: null, up: null });
  meter.record(5000, 2500, 'a');
  meter.record(1000, null, 'b');
  assert.deepEqual(meter.read('a'), { down: null, up: null });
  now = 250;
  assert.deepEqual(meter.read('a'), { down: 1000, up: 500 });
  assert.deepEqual(meter.read('b'), { down: 200, up: null });
  assert.deepEqual(meter.read(), { down: 1200, up: null });
  meter.forget('a');
  assert.deepEqual(meter.read('a'), { down: null, up: null });
  now = 5250;
  assert.deepEqual(meter.read(), { down: null, up: null });
  meter.record(0, 0, 'c');
  now = 5500;
  assert.deepEqual(meter.read('c'), { down: 0, up: 0 });
  assert.equal(ui.trafficText(undefined), '—');
  assert.equal(ui.trafficText({ down: null, up: null }), '—');
  assert.match(ui.trafficText({ down: 1024, up: null }), /1\.0 KiB\/s.*—/);
  assert.match(ui.trafficText({ down: 0, up: 0 }), /0 B\/s.*0 B\/s/);
});

test('只有传输路径计入速率，握手、索引和空轮询不混入', async () => {
  const secret = 'synthetic-transfer-paths';
  const verify = endpoints.createSyncRequestVerifier(':memory:');
  const server = endpoints.createSyncHttpServer({
    contentSync: true,
    passphrase: () => secret,
    verify,
    waitForDatabase: async () => {},
    call: async action => (action === 'syncOps' ? [] : []),
    getVersion: () => 'test',
    deviceId: 'peer',
    async promoteLegacyDecisions() {},
    async writeConflicts() {},
    onError() {},
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const post = client.syncPeerPost('127.0.0.1:' + server.address().port, secret, 'device');
    await post('/sync/health', {});
    await post('/sync/ping', { deviceId: 'device', name: 'Peer', port: 1 });
    await post('/sync/ids', {});
    await new Promise(r => setTimeout(r, 270));
    assert.deepEqual(endpoints.syncTraffic.read(), { down: null, up: null });
    const data = { ids: [] };
    await post('/sync/fetch', data);
    await new Promise(r => setTimeout(r, 270));
    const written = Buffer.byteLength(JSON.stringify(data));
    const received = Buffer.byteLength(JSON.stringify({ ops: [] }));
    assert.deepEqual(endpoints.syncTraffic.read(), { down: written / 5, up: received / 5 });
    assert.ok(traffic.isTransferPath('/sync/push'));
    assert.ok(traffic.isTransferPath('/sync/content/asset'));
    assert.ok(!traffic.isTransferPath('/sync/ids'));
    assert.ok(!traffic.isTransferPath('/sync/health'));
    const activity = {};
    const done = traffic.trackRequest(activity, '/sync/fetch');
    assert.equal(activity.transfers, 1);
    done();
    assert.equal(activity.transfers, undefined);
    traffic.trackRequest(activity, '/sync/ids', true);
    assert.equal(activity.incomingChecks, 1);
  } finally {
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    verify.close();
  }
});

test('探测失败不覆盖 10 分钟内的成功握手，过期后才显示失败', () => {
  const now = 1_000_000;
  const address = '127.0.0.1:1';
  const failed = { address, ok: false, at: now, message: '未连接' };
  const state = { status: {} };
  const device = { addresses: [address], verifiedAt: now - 60_000, lastAddress: address, probes: [failed] };
  const probes = ui.connectionProbes(device, state, now);
  assert.equal(probes.length, 1);
  assert.equal(probes[0].ok, true);
  assert.equal(probes[0].at, device.verifiedAt);
  const effective = { ...device, probes };
  assert.equal(ui.deviceStatus(state, effective, now).title, '已连接');
  assert.equal(ui.deviceSyncDetail(state, effective, now), '最近连接成功');

  const late = now + 540_000;
  const expired = ui.connectionProbes(device, state, late);
  assert.deepEqual(expired, [failed]);
  assert.equal(ui.deviceStatus(state, { ...device, probes: expired }, late).state, 'warning');

  const okProbe = { address, ok: true, at: now - 5_000, ms: 12, message: '连接正常 · 12 ms' };
  const mixed = ui.connectionProbes({ ...device, probes: [okProbe, failed] }, state, now);
  assert.deepEqual(mixed, [okProbe]);
  assert.equal(ui.deviceStatus(state, { ...device, probes: mixed }, now).title, '已连接');

  const peerState = { status: { peers: [{ name: 'X', address, ok: true, at: now - 30_000, message: '' }] } };
  const peerProbes = ui.connectionProbes({ ...device, verifiedAt: 0 }, peerState, now);
  assert.deepEqual(peerProbes, []);
  assert.equal(ui.deviceStatus(peerState, { ...device, verifiedAt: 0, probes: peerProbes }, now).title, '已连接');
});
