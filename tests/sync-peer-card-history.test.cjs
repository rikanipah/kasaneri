// 隔离验证对端当前学习历史按需读取：分页契约、授权前置不发请求、强鉴权与共享路由边界。
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { buildSync } = require('esbuild');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const root = join(__dirname, '..');
const outDir = mkdtempSync(join(tmpdir(), 'kn-peer-card-history-'));
after(() => rmSync(outDir, { recursive: true, force: true }));

function bundle(entry, name) {
  const outfile = join(outDir, name);
  buildSync({
    entryPoints: [join(root, entry)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile,
    logLevel: 'silent',
  });
  return require(outfile);
}

function bundleHttp() {
  const outfile = join(outDir, 'http.cjs');
  buildSync({
    stdin: {
      contents: [
        "export { createSyncHttpServer } from './src/sync/auth-transport/server';",
        "export { createSyncRequestVerifier } from './src/sync/auth-transport/request-auth';",
        "export { syncPeerPost } from './src/sync/auth-transport/peers';",
      ].join('\n'),
      resolveDir: root,
      loader: 'ts',
    },
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    outfile,
    logLevel: 'silent',
  });
  return require(outfile);
}

const transport = bundle('src/sync/auth-transport/card-history-transport.ts', 'transport.cjs');
const peer = bundle('src/sync/runtime/peer-card-history.ts', 'peer.cjs');
const http = bundleHttp();

const LOCAL = '11111111-1111-4111-8111-111111111111';
const PEER = '22222222-2222-4222-8222-222222222222';
const GEN = 'a'.repeat(64);
const SECRET = 'isolated-peer-history';
const FILE = '2026-01-01T00-00-00-000Z_0123456789abcdef0123.json';
const ROUTE = { sharedId: 'lib-1', deviceId: LOCAL, targetId: PEER, inviteId: 'inv-1' };

function makeState(overrides = {}) {
  const share = {
    sharedId: 'lib-1',
    deviceId: PEER,
    inviteId: 'inv-1',
    name: '资料库',
    direction: 'out',
    status: 'accepted',
    queued: false,
    ...(overrides.share || {}),
  };
  const device = {
    deviceId: PEER,
    name: '平板',
    addresses: ['192.168.1.9:38641'],
    lastAddress: '192.168.1.9:38641',
    paused: false,
    verifiedAt: 1,
    ...(overrides.device || {}),
  };
  const record = {
    file: FILE,
    at: 6000,
    peer: '192.168.1.9:38641',
    peerDeviceId: PEER,
    archived: false,
    detail: {
      nodeId: 'card-1',
      opId: 'op-in',
      opAt: 6000,
      localAt: 5000,
      reason: 'diverged',
      incoming: { id: 'op-in', kind: 'fsrs', nodeId: 'card-1', reviewedAt: 6000 },
      local: { id: 'op-l', kind: 'fsrs', nodeId: 'card-1', reviewedAt: 5000 },
      localState: null,
    },
    ...(overrides.record || {}),
  };
  const calls = [];
  const shareRows = () => (overrides.shares ? overrides.shares([share]) : [share]);
  const state = {
    deviceId: LOCAL,
    deviceName: '电脑',
    passphrase: 'secret',
    sharedId: 'lib-1',
    config: { enabled: overrides.enabled ?? true, startEnabled: true, port: 38641, peers: [] },
    devices: { list: () => (overrides.devices ? overrides.devices([device]) : [device]) },
    shares: {
      byLibrary: () => shareRows(),
      pair: (sharedId, deviceId) => shareRows().find(row => row.sharedId === sharedId && row.deviceId === deviceId),
      find: inviteId => shareRows().find(row => row.inviteId === inviteId),
      list: () => shareRows(),
    },
    deps: {
      contentSync: overrides.contentSync ?? true,
      requirePriorityScale: overrides.requirePriorityScale ?? true,
      getVersion: () => '1.0.0',
      isLibrarySyncEnabled: () => overrides.libraryEnabled ?? true,
      isGlobalPaused: () => overrides.globalPaused ?? false,
      call: async (action, payload) => {
        calls.push({ action, payload });
        if (action === 'syncConflictRecords') return overrides.records ? overrides.records(record) : [record];
        if (action === 'syncPriorityScale') return { scale: 'ascending-v1', generation: GEN };
        throw Error('unexpected action ' + action);
      },
    },
  };
  return { state, calls, share, device, record };
}

function makeIo(options = {}) {
  const log = { verify: [], posts: [], declaration: 0 };
  const io = {
    verifyDevice: async (address, id, secret, signal, share) => {
      log.verify.push({ address, id, secret, share });
      return options.verify ? options.verify(address, id, secret, signal, share) : { pendingSend: 0, pendingApply: 0 };
    },
    syncPeerPost: (address, passphrase) => async (path, body, signal) => {
      log.posts.push({ address, passphrase, path, body });
      if (options.onPost) {
        const reply = await options.onPost(path, body, signal);
        if (reply !== undefined) return reply;
      }
      if (path === '/sync/ping')
        return (
          options.ping ?? {
            deviceId: PEER,
            version: '1.0.0',
            priorityScale: 'ascending-v1',
            restoreGeneration: GEN,
            cardHistory: 1,
          }
        );
      if (path === '/sync/content/card-history')
        return (
          options.history ?? {
            history: [{ id: 'p1', at: 7000, category: 'review', kind: 'review', rating: 3 }],
            total: 1,
          }
        );
      throw Error('unexpected path ' + path);
    },
    libraryDeclaration: async () => {
      log.declaration++;
      return { priorityScale: 'ascending-v1', restoreGeneration: GEN };
    },
  };
  return { io, log };
}

test('cardHistoryRequest 只接受单卡编号、复习/待办分类与非负整数偏移', () => {
  assert.deepEqual(transport.cardHistoryRequest({ id: 'card-1', category: 'review', offset: 0 }), {
    id: 'card-1',
    category: 'review',
    offset: 0,
  });
  assert.deepEqual(transport.cardHistoryRequest({ id: 'card-1', category: 'todo', offset: 200 }), {
    id: 'card-1',
    category: 'todo',
    offset: 200,
  });
  for (const bad of [
    null,
    [],
    'card-1',
    { id: '', category: 'review', offset: 0 },
    { id: 'card-1', category: 'operation', offset: 0 },
    { id: 'card-1', category: 'all', offset: 0 },
    { id: 'card-1', category: 'review', offset: -1 },
    { id: 'card-1', category: 'review', offset: 1.5 },
    { id: 'card-1', category: 'review', offset: '0' },
    { id: 'x'.repeat(201), category: 'review', offset: 0 },
  ])
    assert.equal(transport.cardHistoryRequest(bad), null);
});

test('projectCardHistoryPage 只保留 history 与 total，拒绝异常结构', () => {
  const page = transport.projectCardHistoryPage({
    id: 'card-1',
    title: '不外传',
    curve: [1, 2],
    history: [{ id: 'r1', at: 1 }],
    total: 3,
  });
  assert.deepEqual(Object.keys(page).sort(), ['history', 'total']);
  assert.equal(page.total, 3);
  assert.equal(page.history.length, 1);
  for (const bad of [null, [], {}, { history: 'x', total: 1 }, { history: [], total: -1 }, { history: [], total: 1.5 }])
    assert.throws(() => transport.projectCardHistoryPage(bad), /卡片历史数据无效/);
});

test('readCardHistoryRequest 校验失败时不调用 cardInfo，成功时只回传一页 history/total', async () => {
  const calls = [];
  const call = async (action, input) => {
    calls.push({ action, input });
    return { history: [{ id: 'r1', at: 1 }], total: 1, extra: 'drop' };
  };
  assert.equal(await transport.readCardHistoryRequest({ id: '', category: 'review', offset: 0 }, call), null);
  assert.equal(calls.length, 0);
  const page = await transport.readCardHistoryRequest({ id: 'card-1', category: 'todo', offset: 100 }, call);
  assert.deepEqual(calls, [{ action: 'cardInfo', input: { id: 'card-1', category: 'todo', offset: 100 } }]);
  assert.deepEqual(page, { history: [{ id: 'r1', at: 1 }], total: 1 });
});

test('readCardHistoryPage 拒绝结构异常的对端响应', () => {
  assert.deepEqual(transport.readCardHistoryPage({ history: [], total: 0 }), { history: [], total: 0 });
  for (const bad of [
    null,
    [],
    { history: [], total: -1 },
    { history: [], total: '0' },
    { history: 'x', total: 0 },
    { history: [{ at: 1 }], total: 1 },
    { history: [{ id: 'r1', at: '1' }], total: 1 },
    { history: new Array(1001).fill({ id: 'r', at: 1 }), total: 1001 },
  ])
    assert.throws(() => transport.readCardHistoryPage(bad), /对端返回的学习历史数据无效/);
});

test('requestPeerCardHistory 拒绝非法输入与不存在的冲突记录，不发出任何网络请求', async () => {
  const { state, calls } = makeState();
  const { io, log } = makeIo();
  for (const bad of [null, { file: '../evil.json', offset: 0 }, { file: FILE, offset: -1 }, { file: FILE, offset: 0.5 }])
    await assert.rejects(peer.requestPeerCardHistory(state, bad, io), /无效请求/);
  assert.equal(calls.length, 0);
  assert.equal(log.verify.length, 0);
  assert.equal(log.posts.length, 0);
  const missing = makeState({ records: () => [] });
  await assert.rejects(peer.requestPeerCardHistory(missing.state, { file: FILE, offset: 0 }, io), /冲突记录不存在/);
  assert.equal(log.verify.length, 0);
  assert.equal(log.posts.length, 0);
});

test('requestPeerCardHistory 缺少已核验对端设备标识时拒绝，不推测来源也不发请求', async () => {
  const { state } = makeState({ record: { peerDeviceId: undefined } });
  const { io, log } = makeIo();
  await assert.rejects(peer.requestPeerCardHistory(state, { file: FILE, offset: 0 }, io), /无法确定对端设备/);
  assert.equal(log.verify.length, 0);
  assert.equal(log.posts.length, 0);
});

test('requestPeerCardHistory 只接受已配对、未暂停且已接受共享的本库设备', async () => {
  const cases = [
    [{ devices: () => [] }, /未配对或已移除/],
    [{ device: { paused: true } }, /对端设备已暂停/],
    [{ share: { status: 'pending' } }, /未与对端共享或同步已暂停/],
    [{ share: { queued: true } }, /未与对端共享或同步已暂停/],
    [{ shares: () => [] }, /未与对端共享或同步已暂停/],
    [{ libraryEnabled: false }, /未与对端共享或同步已暂停/],
    [{ enabled: false }, /未与对端共享或同步已暂停/],
    [{ globalPaused: true }, /未与对端共享或同步已暂停/],
    [{ contentSync: false }, /未启用卡片内容同步/],
  ];
  for (const [overrides, pattern] of cases) {
    const { state } = makeState(overrides);
    const { io, log } = makeIo();
    await assert.rejects(peer.requestPeerCardHistory(state, { file: FILE, offset: 0 }, io), pattern);
    assert.equal(log.verify.length, 0);
    assert.equal(log.posts.length, 0);
  }
});

test('requestPeerCardHistory 核验身份后经共享路由读取冲突卡的当前历史一页', async () => {
  const { state, calls } = makeState();
  const { io, log } = makeIo();
  const page = await peer.requestPeerCardHistory(state, { file: FILE, offset: 100 }, io);
  assert.deepEqual(page, {
    history: [{ id: 'p1', at: 7000, category: 'review', kind: 'review', rating: 3 }],
    total: 1,
  });
  assert.ok(calls.some(call => call.action === 'syncConflictRecords'));
  assert.equal(log.declaration, 1);
  assert.equal(log.verify.length, 1);
  assert.deepEqual(log.verify[0], {
    address: '192.168.1.9:38641',
    id: PEER,
    secret: 'secret',
    share: ROUTE,
  });
  assert.deepEqual(
    log.posts.map(post => post.path),
    ['/sync/ping', '/sync/content/card-history'],
  );
  assert.ok(log.posts.every(post => post.address === '192.168.1.9:38641' && post.passphrase === 'secret'));
  assert.deepEqual(log.posts[0].body, {
    share: ROUTE,
    data: {
      deviceId: LOCAL,
      name: '电脑',
      port: 38641,
      version: '1.0.0',
      priorityScale: 'ascending-v1',
      restoreGeneration: GEN,
    },
  });
  assert.deepEqual(log.posts[1].body, {
    share: ROUTE,
    data: {
      id: 'card-1',
      category: 'review',
      offset: 100,
      version: '1.0.0',
      priorityScale: 'ascending-v1',
      restoreGeneration: GEN,
    },
  });
});

test('requestPeerCardHistory 对待办冲突沿用待办分类', async () => {
  const { state, record } = makeState();
  record.detail.incoming.kind = 'reading';
  record.detail.local.kind = 'reading';
  const { io, log } = makeIo();
  await peer.requestPeerCardHistory(state, { file: FILE, offset: 0 }, io);
  assert.equal(log.posts[1].body.data.category, 'todo');
});

test('requestPeerCardHistory 对端缺少能力、身份不符、恢复代次或刻度不一致时中止，不请求历史', async () => {
  const cases = [
    [{ ping: { deviceId: PEER, priorityScale: 'ascending-v1', restoreGeneration: GEN } }, /对端版本不支持/],
    [{ ping: { deviceId: '33333333-3333-4333-8333-333333333333', cardHistory: 1 } }, /设备标识与对端不匹配/],
    [
      { ping: { deviceId: PEER, priorityScale: 'ascending-v1', restoreGeneration: 'b'.repeat(64), cardHistory: 1 } },
      /整库恢复记录不同/,
    ],
    [{ ping: { deviceId: PEER, priorityScale: 'legacy-v0', restoreGeneration: GEN, cardHistory: 1 } }, /对端版本不一致/],
    [{ history: { history: 'broken', total: 1 } }, /对端返回的学习历史数据无效/],
  ];
  for (const [options, pattern] of cases) {
    const { state } = makeState();
    const { io, log } = makeIo(options);
    await assert.rejects(peer.requestPeerCardHistory(state, { file: FILE, offset: 0 }, io), pattern);
    assert.ok(log.posts.some(post => post.path === '/sync/ping'));
    if (!options.history) assert.equal(log.posts.filter(post => post.path === '/sync/content/card-history').length, 0);
  }
});

test('requestPeerCardHistory 在核验期间授权被撤销时停止后续请求', async () => {
  const { state, share } = makeState();
  const { io, log } = makeIo({
    onPost: path => {
      if (path === '/sync/ping') share.status = 'revoked';
      return undefined;
    },
  });
  await assert.rejects(peer.requestPeerCardHistory(state, { file: FILE, offset: 0 }, io), /共享状态已改变/);
  assert.deepEqual(
    log.posts.map(post => post.path),
    ['/sync/ping'],
  );
});

test('requestPeerCardHistory 在非强制刻度模式下不附加声明字段', async () => {
  const { state } = makeState({ requirePriorityScale: false });
  const { io, log } = makeIo({ ping: { deviceId: PEER, cardHistory: 1 } });
  await peer.requestPeerCardHistory(state, { file: FILE, offset: 0 }, io);
  assert.equal(log.declaration, 0);
  assert.deepEqual(log.posts[0].body.data, { deviceId: LOCAL, name: '电脑', port: 38641 });
  assert.deepEqual(log.posts[1].body.data, { id: 'card-1', category: 'review', offset: 0 });
});

// 隔离 HTTP 层：真实签名校验、共享路由授权、声明与恢复代次边界。
async function startServer(overrides = {}) {
  const calls = [];
  const server = http.createSyncHttpServer({
    contentSync: overrides.contentSync ?? true,
    requirePriorityScale: true,
    passphrase: () => SECRET,
    verify: http.createSyncRequestVerifier(':memory:'),
    waitForDatabase: async () => {},
    getVersion: () => '1.0.0',
    getBuild: () => null,
    deviceId: PEER,
    promoteLegacyDecisions: async () => {},
    writeConflicts: async () => {},
    sharing: {
      allow: route =>
        route
          ? route.sharedId === 'lib-1' && route.targetId === PEER && route.deviceId === LOCAL && route.inviteId === 'inv-1'
          : true,
      receive: () => ({}),
    },
    call: async (action, input) => {
      calls.push({ action, input });
      if (action === 'syncPriorityScale') return { scale: 'ascending-v1', generation: GEN };
      if (action === 'cardInfo')
        return { id: input.id, title: '不外传', history: [{ id: 'r1', at: 1000, category: 'review' }], total: 1, curve: [] };
      throw Error('unexpected ' + action);
    },
    onError: () => {},
  });
  server.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const base = '127.0.0.1:' + server.address().port;
  return { server, base, calls, close: () => new Promise(resolve => server.close(resolve)) };
}

const declared = { version: '1.0.0', priorityScale: 'ascending-v1', restoreGeneration: GEN };

test('HTTP 对端历史路径必须经共享路由、强签名与声明校验，只返回 history/total', async () => {
  const { server, base, calls, close } = await startServer();
  try {
    const send = (body, secret = SECRET) => http.syncPeerPost(base, secret)('/sync/content/card-history', body);
    const statusOf = error => {
      assert.ok(error, '应拒绝请求');
      return error.status;
    };
    // 无共享路由：即使签名与声明有效也一律 403，且不调用 cardInfo。
    const noRoute = await send({ id: 'card-1', category: 'review', offset: 0, ...declared }).catch(statusOf);
    assert.equal(noRoute, 403);
    assert.equal(calls.filter(call => call.action === 'cardInfo').length, 0);
    // 签名错误 401。
    const badSign = await send({ share: ROUTE, data: { id: 'card-1', category: 'review', offset: 0, ...declared } }, 'wrong').catch(
      statusOf,
    );
    assert.equal(badSign, 401);
    // 非本库共享路由 403。
    const wrongRoute = await send({
      share: { ...ROUTE, sharedId: 'lib-2' },
      data: { id: 'card-1', category: 'review', offset: 0, ...declared },
    }).catch(statusOf);
    assert.equal(wrongRoute, 403);
    // 恢复代次不一致 428；刻度声明不符 412。
    const badGen = await send({
      share: ROUTE,
      data: { id: 'card-1', category: 'review', offset: 0, ...declared, restoreGeneration: 'b'.repeat(64) },
    }).catch(statusOf);
    assert.equal(badGen, 428);
    const badScale = await send({
      share: ROUTE,
      data: { id: 'card-1', category: 'review', offset: 0, ...declared, priorityScale: 'legacy-v0' },
    }).catch(statusOf);
    assert.equal(badScale, 412);
    // 请求体校验失败 400。
    const badBody = await send({
      share: ROUTE,
      data: { id: '', category: 'review', offset: 0, ...declared },
    }).catch(statusOf);
    assert.equal(badBody, 400);
    assert.equal(calls.filter(call => call.action === 'cardInfo').length, 0);
    // 合法请求只返回 history/total。
    const reply = await send({
      share: ROUTE,
      data: { id: 'card-1', category: 'review', offset: 0, ...declared },
    });
    assert.deepEqual(reply, { history: [{ id: 'r1', at: 1000, category: 'review' }], total: 1 });
    assert.deepEqual(calls.filter(call => call.action === 'cardInfo'), [
      { action: 'cardInfo', input: { id: 'card-1', category: 'review', offset: 0 } },
    ]);
    // ping 能力位声明支持按需读取当前历史。
    const ping = await http.syncPeerPost(base, SECRET)('/sync/ping', {
      share: ROUTE,
      data: { deviceId: LOCAL, ...declared },
    });
    assert.equal(ping.cardHistory, 1);
  } finally {
    await close();
  }
});

test('HTTP 未启用内容同步的对端不提供对端历史路径', async () => {
  const { base, close } = await startServer({ contentSync: false });
  try {
    const error = await http
      .syncPeerPost(base, SECRET)('/sync/content/card-history', {
        share: ROUTE,
        data: { id: 'card-1', category: 'review', offset: 0, ...declared },
      })
      .catch(reason => reason);
    assert.equal(error.status, 404);
  } finally {
    await close();
  }
});
