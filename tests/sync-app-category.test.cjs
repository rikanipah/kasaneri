// 测试版与正式版同步隔离：HTTP 服务端与客户端按 appCategory 双向校验。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { once } = require('node:events');
const { createServer } = require('node:http');
const {
  createSyncHttpServer,
  createSyncRequestVerifier,
  syncPeerPost,
} = require('../dist/storage-test.cjs');

const SECRET = 'app-category-secret';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function createCategoryServer(t, appCategory) {
  const verify = createSyncRequestVerifier(':memory:');
  const calls = [];
  const pairRequests = [];
  let waitForDatabase = 0;
  const server = createSyncHttpServer({
    contentSync: false,
    passphrase: () => SECRET,
    verify,
    waitForDatabase: async () => {
      waitForDatabase += 1;
    },
    call: async action => {
      calls.push(action);
      return null;
    },
    getVersion: () => 'test',
    deviceId: 'server-device',
    promoteLegacyDecisions: async () => {},
    writeConflicts: async () => {},
    pairRequest: (payload, remoteIp) => {
      pairRequests.push({ payload, remoteIp });
      return { ok: true, accepted: true };
    },
    onError: () => {},
    ...(appCategory === undefined ? {} : { appCategory }),
  });
  const port = await listen(server);
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    verify.close?.();
  });
  return {
    base: `127.0.0.1:${port}`,
    calls,
    pairRequests,
    waitForDatabase: () => waitForDatabase,
  };
}

test('同类别客户端允许 health 与 pair-request，并支持 peerId 为空', async t => {
  for (const category of ['test', 'formal']) {
    const server = await createCategoryServer(t, category);
    const health = await syncPeerPost(server.base, SECRET, undefined, category)('/sync/health', {});
    assert.equal(health.app, 'leafloop', `${category} 同类 health 应放行`);
    assert.ok(server.waitForDatabase() >= 1, `${category} 同类 health 应正常进入数据库等待`);
    assert.deepEqual(server.calls, [], `${category} health 不应调用业务动作`);

    const payload = { deviceId: 'peer-device', name: 'Peer', port: 38641, decision: 'request' };
    const pair = await syncPeerPost(server.base, SECRET, 'peer-id', category)('/sync/pair-request', payload);
    assert.equal(pair.ok, true, `${category} 同类 pair-request 应放行`);
    assert.equal(server.pairRequests.length, 1, `${category} 同类 pair-request 应调用 pairRequest`);
    assert.deepEqual(server.pairRequests[0].payload, payload);
    assert.equal(server.pairRequests[0].remoteIp, '127.0.0.1');
  }
});

test('异类客户端双向拒绝，且不调用 pairRequest、waitForDatabase、call', async t => {
  for (const [serverCategory, clientCategory] of [
    ['test', 'formal'],
    ['formal', 'test'],
  ]) {
    const server = await createCategoryServer(t, serverCategory);
    await assert.rejects(
      syncPeerPost(server.base, SECRET, undefined, clientCategory)('/sync/health', {}),
      `${serverCategory} 服务应拒绝 ${clientCategory} 客户端 health`,
    );
    await assert.rejects(
      syncPeerPost(server.base, SECRET, 'peer-id', clientCategory)('/sync/pair-request', {
        deviceId: 'peer-device',
        name: 'Peer',
        port: 38641,
        decision: 'request',
      }),
      `${serverCategory} 服务应拒绝 ${clientCategory} 客户端 pair-request`,
    );
    await assert.rejects(
      syncPeerPost(server.base, SECRET, 'peer-id', clientCategory)('/sync/ping', {}),
      `${serverCategory} 服务应拒绝 ${clientCategory} 客户端业务请求`,
    );
    assert.equal(server.pairRequests.length, 0, '异类请求不得调用 pairRequest');
    assert.equal(server.waitForDatabase(), 0, '异类请求不得调用 waitForDatabase');
    assert.deepEqual(server.calls, [], '异类请求不得调用 call');
  }
});

test('无类别客户端不得连接有类别服务，反之亦然', async t => {
  for (const serverCategory of ['test', 'formal']) {
    const server = await createCategoryServer(t, serverCategory);
    await assert.rejects(
      syncPeerPost(server.base, SECRET)('/sync/health', {}),
      `${serverCategory} 服务应拒绝无类别客户端 health`,
    );
    await assert.rejects(
      syncPeerPost(server.base, SECRET, 'peer-id')('/sync/pair-request', {
        deviceId: 'peer-device',
        name: 'Peer',
        port: 38641,
        decision: 'request',
      }),
      `${serverCategory} 服务应拒绝无类别客户端 pair-request`,
    );
    await assert.rejects(
      syncPeerPost(server.base, SECRET, 'peer-id')('/sync/ping', {}),
      `${serverCategory} 服务应拒绝无类别客户端业务请求`,
    );
    assert.equal(server.pairRequests.length, 0, '无类别请求不得调用 pairRequest');
    assert.equal(server.waitForDatabase(), 0, '无类别请求不得调用 waitForDatabase');
    assert.deepEqual(server.calls, [], '无类别请求不得调用 call');
  }

  const legacyServer = await createCategoryServer(t, undefined);
  await assert.rejects(
    syncPeerPost(legacyServer.base, SECRET, undefined, 'test')('/sync/health', {}),
    '有类别客户端不得连接未声明类别的服务 health',
  );
  await assert.rejects(
    syncPeerPost(legacyServer.base, SECRET, 'peer-id', 'formal')('/sync/pair-request', {
      deviceId: 'peer-device',
      name: 'Peer',
      port: 38641,
      decision: 'request',
    }),
    '有类别客户端不得连接未声明类别的服务 pair-request',
  );
  await assert.rejects(
    syncPeerPost(legacyServer.base, SECRET, 'peer-id', 'test')('/sync/ping', {}),
    '有类别客户端不得连接未声明类别的服务业务请求',
  );
  assert.equal(legacyServer.pairRequests.length, 0, '未声明类别服务不得收到业务 pairRequest');
  assert.deepEqual(legacyServer.calls, [], '未声明类别服务不得收到业务 call');
});

test('有类别客户端先预检 OPTIONS /sync/category，旧端未声明类别时不发送业务 POST', async t => {
  for (const [label, respond] of [
    ['旧端 404', res => res.writeHead(404).end()],
    [
      '旧端 200 但未声明类别',
      res => res.writeHead(200, { 'content-type': 'application/json' }).end('{}'),
    ],
  ]) {
    const requests = [];
    const legacy = createServer((req, res) => {
      req.resume();
      requests.push({ method: req.method, url: req.url });
      if (req.method === 'OPTIONS' && req.url === '/sync/category') {
        respond(res);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
    });
    const port = await listen(legacy);
    t.after(async () => {
      legacy.closeAllConnections();
      await new Promise(resolve => legacy.close(resolve));
    });
    const base = `127.0.0.1:${port}`;

    await assert.rejects(
      syncPeerPost(base, SECRET, undefined, 'test')('/sync/health', {}),
      `${label} 时不得继续 health 业务 POST`,
    );
    await assert.rejects(
      syncPeerPost(base, SECRET, 'peer-id', 'formal')('/sync/pair-request', {
        deviceId: 'peer-device',
        name: 'Peer',
        port: 38641,
        decision: 'request',
      }),
      `${label} 时不得继续 pair-request 业务 POST`,
    );
    await assert.rejects(
      syncPeerPost(base, SECRET, 'peer-id', 'test')('/sync/ping', {}),
      `${label} 时不得继续 ping 业务 POST`,
    );

    assert.ok(requests.length >= 1, `${label} 应先发生类别预检`);
    assert.ok(
      requests.every(item => item.method === 'OPTIONS' && item.url === '/sync/category'),
      `${label} 只允许 OPTIONS /sync/category，不得发送业务 POST：${JSON.stringify(requests)}`,
    );
  }
});
