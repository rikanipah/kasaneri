/** 回归测试：全局暂停启动、临时待处理请求、重名库自动后缀、强制同步元数据与分叉裁决。 */
const assert = require('node:assert/strict');
const { test, after } = require('node:test');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const { basename, dirname, join, resolve } = require('node:path');
const { once } = require('node:events');
const { build, buildSync } = require('esbuild');

const {
  createSyncService,
  createSharingHost,
  createRestoreChannel,
  distributeRestore,
  createSyncHttpServer,
  createSyncRequestVerifier,
  readLibraryRegistry,
  setActiveLibrary,
  createLibraryEntry,
  openLibraryV48,
  createArchive,
  unpackArchive,
  restoreSnapshot,
  Repository,
} = require('../dist/storage-test.cjs');

const bundleTemp = fs.mkdtempSync(join(os.tmpdir(), 'kn-sync-fp-bundle-'));
after(() => {
  assert.equal(dirname(resolve(bundleTemp)), resolve(os.tmpdir()));
  assert.match(basename(bundleTemp), /^kn-sync-fp-bundle-/);
  fs.rmSync(bundleTemp, { recursive: true, force: true, maxRetries: 3 });
});

function bundle(name, source) {
  const outfile = join(bundleTemp, name + '.cjs');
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

const extra = bundle(
  'extra',
  `
  export { dedupeLibraryLabel, createLibraryAtPath } from './app/libraries';
  export { inspectRestore, pullRestore } from './sync/auth-transport/restore-transfer';
  export { createShareBook } from './sync/runtime/share-book';
  export { knownForkDetails } from './app/restore-forks';
`,
);

async function freePort() {
  const probe = net.createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(done => probe.close(done));
  return port;
}

async function waitUntil(check, timeoutMs = 8000, stepMs = 40) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise(r => setTimeout(r, stepMs));
  }
  if (lastError) throw lastError;
  throw Error(`waitUntil timed out after ${timeoutMs} ms`);
}

function forceLoopbackListen(t) {
  const origListen = net.Server.prototype.listen;
  t.mock.method(net.Server.prototype, 'listen', function (options, ...args) {
    return origListen.call(this, typeof options === 'object' ? { ...options, host: '127.0.0.1' } : options, ...args);
  });
}

// ---------------------------------------------------------------------------
// 1. globalPauseOnOpen
// ---------------------------------------------------------------------------

test('globalPauseOnOpen：启动全局暂停、单库/单设备偏好不唤醒网络、全局恢复尊重单向暂停、全局暂停立即停网并中止在途回合', async t => {
  forceLoopbackListen(t);
  const root = fs.mkdtempSync(join(os.tmpdir(), 'kn-global-pause-'));
  const secret = 'global-pause-secret';
  const servers = [];
  let service;
  t.after(async () => {
    if (service) await service.suspend();
    for (const s of servers) {
      s.server.closeAllConnections();
      await new Promise(r => s.server.close(r));
      s.verify.close();
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  async function startPeer(name, onPing) {
    const deviceId = randomUUID();
    const verify = createSyncRequestVerifier(':memory:');
    let healthHits = 0;
    let pingHits = 0;
    const server = createSyncHttpServer({
      contentSync: true,
      passphrase: () => secret,
      verify,
      deviceId,
      getVersion: () => 'test',
      waitForDatabase: async () => {},
      call: async action => {
        if (action === 'syncIdsAll') return { ids: [], retiredIds: [] };
        if (action === 'syncContentList') return { ids: [], nextAfter: null };
        if (action === 'syncSettingsExport') return [];
        if (action === 'syncSettingsReceive') return { applied: [], conflicts: [], skipped: 0, rejected: 0 };
        if (action === 'syncDecisions') return [];
        if (action === 'syncOpIndex') return null;
        return {};
      },
      peerContacted: () => {
        healthHits++;
      },
      peerSeen: () => {
        pingHits++;
        onPing?.();
      },
      promoteLegacyDecisions: async () => {},
      writeConflicts: async () => {},
      onError: () => {},
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = '127.0.0.1:' + server.address().port;
    const entry = {
      name,
      deviceId,
      address,
      server,
      verify,
      healthHits: () => healthHits,
      pingHits: () => pingHits,
    };
    servers.push(entry);
    return entry;
  }

  const peer1 = await startPeer('Peer-1');
  const peer2 = await startPeer('Peer-2');

  const stateDir = join(root, 'state');
  const dataDir = join(root, 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // 预先准备双库和双配对设备（含一条已接受的共享授权，便于验证同步回合与暂停中止）。
  const reg = readLibraryRegistry(stateDir);
  const alpha = reg.libraries[0];
  const beta = createLibraryEntry(stateDir, dataDir, 'Beta').created;
  const localPort = await freePort();

  fs.writeFileSync(
    join(stateDir, 'sync-devices.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        devices: [
          {
            deviceId: peer1.deviceId,
            name: peer1.name,
            addresses: [peer1.address],
            paused: false,
            verifiedAt: Date.now(),
            lastAddress: peer1.address,
          },
          {
            deviceId: peer2.deviceId,
            name: peer2.name,
            addresses: [peer2.address],
            paused: false,
            verifiedAt: Date.now(),
            lastAddress: peer2.address,
          },
        ],
        pins: [
          [peer1.address, peer1.deviceId],
          [peer2.address, peer2.deviceId],
        ],
      },
      null,
      2,
    ),
    'utf8',
  );

  // 阻塞中的 sync:now 门控，用于验证全局 pause 能中止在途回合。
  let cycleGate;
  const handlers = new Map();
  const sharing = createSharingHost({
    stateDir,
    dataDir,
    baseDir: resolve('dist'),
    pick: async () => undefined,
    isBusy: () => false,
  });

  service = createSyncService({
    stateDir,
    dataDir,
    globalPauseOnOpen: true,
    sharing,
    contentSync: true,
    libraryId: () => readLibraryRegistry(stateDir).activeId,
    libraryRoot: () => readLibraryRegistry(stateDir).libraries.find(x => x.id === readLibraryRegistry(stateDir).activeId)?.path,
    isLibrarySyncEnabled: () => true,
    isMainWindow: s => s === 'main',
    isSyncWindow: s => s === 'manager',
    isEditingElsewhere: () => false,
    isDatabaseRunning: () => true,
    waitForDatabase: async () => {},
    getVersion: () => 'test',
    writeLog: () => {},
    call: async (action, payload) => {
      if (action === 'settingGet') {
        if (payload.key === 'syncSettings') return { startEnabled: true, port: localPort, peers: [{ name: peer1.name, address: peer1.address }] };
        if (payload.key === 'syncSecret') return { pass: Buffer.from(secret).toString('base64') };
        if (payload.key === 'syncDeviceName') return 'Local-PC';
        return null;
      }
      if (action === 'syncPendingCounts') return { dirty: 0, staged: 0, pending: 0 };
      if (action === 'syncSettingsConflicts' || action === 'syncConflictRecords') return [];
      if (action === 'syncIdsAll') {
        if (cycleGate) {
          cycleGate.entered.resolve();
          await cycleGate.release.promise;
        }
        return { ids: [], retiredIds: [] };
      }
      if (action === 'syncReplayPending' || action === 'syncSettingsReceive') return { applied: [], conflicts: [] };
      if (action === 'syncContentList') return { ids: [], nextAfter: null };
      if (action === 'syncContentGc') return { versions: 0 };
      return [];
    },
  });
  service.registerIpc({ handle: (k, fn) => handlers.set(k, fn) });
  const invoke = (key, payload, sender = 'manager') => handlers.get('sync:' + key)({ sender }, payload);

  await service.loadSettings();

  // (1) 启动时处于全局暂停：不监听、不发现、不探测对端。
  assert.equal(service.isGlobalPaused(), true);
  const initialStatus = await invoke('status', { light: true });
  assert.equal(initialStatus.paused, true);
  assert.equal(initialStatus.listening, false);
  assert.ok(initialStatus.libraries.every(row => row.phase === 'paused' && row.paused === false));
  const initialDevices = await invoke('devices', { action: 'list' });
  assert.equal(initialDevices.discovering, false);
  assert.ok(initialDevices.paired.every(d => d.probes === undefined));
  await new Promise(r => setTimeout(r, 400));
  assert.equal(peer1.healthHits(), 0);
  assert.equal(peer2.healthHits(), 0);

  // (2) 全局暂停期间操作单库 pause/resume 与单设备 pause/resume/discover 只改偏好，不启动监听、发现或探测。
  await invoke('manage', { action: 'pause', libraryId: beta.id });
  await invoke('manage', { action: 'resume', libraryId: alpha.id });
  await invoke('devices', { action: 'pause', deviceId: peer1.deviceId });
  await invoke('devices', { action: 'resume', deviceId: peer1.deviceId });
  await invoke('devices', { action: 'pause', deviceId: peer2.deviceId });
  await invoke('devices', { action: 'discover' });

  assert.equal(service.isGlobalPaused(), true);
  const pausedStatus = await invoke('status', { light: true });
  assert.equal(pausedStatus.paused, true);
  assert.equal(pausedStatus.listening, false);
  assert.equal(pausedStatus.libraries.find(r => r.libraryId === beta.id).paused, true);
  assert.equal(pausedStatus.libraries.find(r => r.libraryId === alpha.id).paused, false);

  const pausedDevices = await invoke('devices', { action: 'list' });
  assert.equal(pausedDevices.discovering, false);
  assert.equal(pausedDevices.paired.find(d => d.deviceId === peer1.deviceId).paused, false);
  assert.equal(pausedDevices.paired.find(d => d.deviceId === peer1.deviceId).probes, undefined);
  assert.equal(pausedDevices.paired.find(d => d.deviceId === peer2.deviceId).paused, true);
  assert.equal(pausedDevices.paired.find(d => d.deviceId === peer2.deviceId).probes, undefined);
  assert.equal(peer1.healthHits(), 0);
  assert.equal(peer2.healthHits(), 0);

  // (3) 全局 resume：解锁同步，启动监听、局域网发现、对端探测，且尊重单库/单设备暂停状态。
  await invoke('manage', { action: 'resume' });
  assert.equal(service.isGlobalPaused(), false);
  const resumedStatus = await invoke('status', { light: true });
  assert.equal(resumedStatus.paused, false);
  assert.equal(resumedStatus.listening, true);
  assert.equal(resumedStatus.libraries.find(r => r.libraryId === beta.id).paused, true);
  assert.equal(resumedStatus.libraries.find(r => r.libraryId === beta.id).phase, 'paused');
  assert.equal(resumedStatus.libraries.find(r => r.libraryId === alpha.id).paused, false);
  assert.notEqual(resumedStatus.libraries.find(r => r.libraryId === alpha.id).phase, 'paused');

  const probedDevices = await waitUntil(async () => {
    const snap = await invoke('devices', { action: 'list' });
    const d1 = snap.paired.find(d => d.deviceId === peer1.deviceId);
    return d1?.probes?.some(p => p.ok) ? snap : null;
  });
  assert.equal(probedDevices.discovering, true);
  assert.ok(peer1.healthHits() > 0);
  const d2 = probedDevices.paired.find(d => d.deviceId === peer2.deviceId);
  assert.equal(d2.paused, true);
  assert.equal(d2.probes, undefined);
  assert.equal(peer2.healthHits(), 0);

  // (4) 启动一个阻塞中的同步回合，再调用全局 pause：中止在途回合、关闭监听、停止发现与探测。
  cycleGate = { entered: Promise.withResolvers(), release: Promise.withResolvers() };
  const inFlight = invoke('now', undefined, 'main').catch(err => err);
  await cycleGate.entered.promise;

  const pausing = invoke('manage', { action: 'pause' });
  // 释放数据库门控，让已 abort 的回合尽快退出；验证同步回合不会继续走完后续对端交换。
  cycleGate.release.resolve();
  await Promise.all([pausing, inFlight]);
  cycleGate = undefined;

  assert.equal(service.isGlobalPaused(), true);
  const stoppedStatus = await invoke('status', { light: true });
  assert.equal(stoppedStatus.paused, true);
  assert.equal(stoppedStatus.listening, false);
  const stoppedDevices = await invoke('devices', { action: 'list' });
  assert.equal(stoppedDevices.discovering, false);
  assert.ok(stoppedDevices.paired.every(d => d.probes === undefined));
  const hitsAfterPause = peer1.healthHits();
  await new Promise(r => setTimeout(r, 300));
  assert.equal(peer1.healthHits(), hitsAfterPause);
  // 两库自身偏好都允许同步。切换前先恢复全局开关，防止单库暂停掩盖监听泄漏。
  await invoke('manage', { action: 'resume', libraryId: beta.id });
  for (const next of [beta, alpha, beta, alpha]) {
    await invoke('manage', { action: 'resume' });
    assert.equal((await invoke('status', { light: true })).listening, true);
    await service.suspend(next.id);
    assert.equal(service.isGlobalPaused(), true);
    setActiveLibrary(stateDir, next.id);
    await service.loadSettings();
    const switched = await invoke('status', { light: true });
    assert.equal(switched.paused, true);
    assert.equal(switched.listening, false);
    assert.equal(switched.libraries.find(row => row.libraryId === next.id).paused, false);
    assert.equal((await invoke('devices', { action: 'list' })).discovering, false);
  }
});

// ---------------------------------------------------------------------------
// 2. Ephemeral pending requests (clearPendingIncoming / requeuePendingOutgoing / pairRequests)
// ---------------------------------------------------------------------------

test('ShareBook：clearPendingIncoming 只清入站待确认，requeuePendingOutgoing 按最新库名重新入队出站待确认', t => {
  const dir = fs.mkdtempSync(join(os.tmpdir(), 'kn-sharebook-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const local = randomUUID();
  const dev1 = randomUUID();
  const dev2 = randomUUID();
  const libInPending = randomUUID();
  const libInAccepted = randomUUID();
  const libOut1 = randomUUID();
  const libOut2 = randomUUID();

  const book = extra.createShareBook(dir, local);
  // 入站 pending
  const inPending = book.receive({
    inviteId: randomUUID(),
    sharedId: libInPending,
    deviceId: dev1,
    targetId: local,
    name: 'IncomingPending',
    status: 'pending',
  });
  // 入站 accepted（不得被 clearPendingIncoming 清除）
  const inAccepted = book.receive({
    inviteId: randomUUID(),
    sharedId: libInAccepted,
    deviceId: dev1,
    targetId: local,
    name: 'IncomingAccepted',
    status: 'pending',
  });
  book.replace(inAccepted, 'accepted', false);
  // 两条出站 pending（均已置 queued: false）
  const out1 = book.invite(libOut1, dev1, 'OldName1');
  book.replace(out1, 'pending', false);
  const out2 = book.invite(libOut2, dev2, 'OldName2');
  book.replace(out2, 'pending', false);

  book.clearPendingIncoming();
  assert.equal(book.find(inPending.inviteId), undefined);
  assert.equal(book.find(inAccepted.inviteId)?.status, 'accepted');
  assert.equal(book.find(out1.inviteId)?.status, 'pending');
  assert.equal(book.find(out2.inviteId)?.status, 'pending');

  // 按设备过滤重投，并刷新 displayName。
  const names = new Map([
    [libOut1, 'FreshDisplay1'],
    [libOut2, 'FreshDisplay2'],
  ]);
  book.requeuePendingOutgoing(dev1, names);
  assert.equal(book.find(out1.inviteId).queued, true);
  assert.equal(book.find(out1.inviteId).name, 'FreshDisplay1');
  assert.equal(book.find(out2.inviteId).queued, false);
  assert.equal(book.find(out2.inviteId).name, 'OldName2');

  // 全量重投剩余设备。
  book.requeuePendingOutgoing(undefined, names);
  assert.equal(book.find(out2.inviteId).queued, true);
  assert.equal(book.find(out2.inviteId).name, 'FreshDisplay2');
});

test('临时待处理请求：重启清空入站设备请求与共享邀请；双端恢复后自动用最新展示名重投出站邀请', { timeout: 30000 }, async t => {
  forceLoopbackListen(t);
  const root = fs.mkdtempSync(join(os.tmpdir(), 'kn-ephemeral-'));
  const secret = 'ephemeral-sync-secret';
  const services = [];
  t.after(async () => {
    for (const s of services) await s.suspend();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  async function makePeer(name) {
    const stateDir = join(root, name, 'state');
    const dataDir = join(root, name, 'data');
    const parent = join(root, name, 'chosen');
    fs.mkdirSync(stateDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(parent, { recursive: true });
    const port = await freePort();
    const address = '127.0.0.1:' + port;
    const handlers = new Map();
    const sharing = createSharingHost({
      stateDir,
      dataDir,
      baseDir: resolve('dist'),
      pick: async () => parent,
      isBusy: () => false,
    });
    const registry = () => readLibraryRegistry(stateDir);
    const current = () => registry().libraries.find(x => x.id === registry().activeId);
    let service;
    const call = async (action, payload) => {
      if (action === 'settingGet') {
        if (payload.key === 'syncSettings') return { startEnabled: true, port, peers: [] };
        if (payload.key === 'syncSecret') return { pass: Buffer.from(secret).toString('base64') };
        if (payload.key === 'syncDeviceName') return name;
        return null;
      }
      if (action === 'syncPendingCounts') return { dirty: 0, staged: 0, pending: 0 };
      if (action === 'syncSettingsConflicts' || action === 'syncConflictRecords') return [];
      if (action === 'syncIdsAll') return { ids: [], retiredIds: [] };
      if (action === 'syncContentList') return { ids: [], nextAfter: null };
      if (action === 'syncContentGc') return { versions: 0 };
      return [];
    };
    async function start() {
      registry();
      service = createSyncService({
        stateDir,
        dataDir,
        globalPauseOnOpen: true,
        sharing,
        call,
        contentSync: true,
        libraryId: () => current().id,
        libraryRoot: () => current().path,
        isLibrarySyncEnabled: () => current().syncEnabled !== false,
        isMainWindow: s => s === 'main',
        isSyncWindow: s => s === 'manager',
        isEditingElsewhere: () => false,
        isDatabaseRunning: () => true,
        waitForDatabase: async () => {},
        getVersion: () => 'test',
        writeLog: () => {},
      });
      services.push(service);
      service.registerIpc({ handle: (k, fn) => handlers.set(k, fn) });
      await service.loadSettings();
    }
    await start();
    const invoke = (key, payload, sender = 'manager') => handlers.get('sync:' + key)({ sender }, payload);
    const id = (await invoke('status', { light: true })).deviceId;
    return {
      name,
      id,
      stateDir,
      address,
      device: { deviceId: id, name, addresses: [address] },
      invoke,
      current,
      manage: (action, libraryId) => invoke('manage', { action, libraryId }),
      devices: (action = 'list', extraArg = {}) => invoke('devices', { action, ...extraArg }),
      shares: (action = 'list', extraArg = {}) => invoke('shares', { action, ...extraArg }),
      stop: () => service.suspend(),
      start,
      async restart() {
        await service.suspend();
        await start();
      },
    };
  }

  const a = await makePeer('MachineA');
  const b = await makePeer('MachineB');

  // 1) 双端先恢复同步；A 单向添加 B 会向 B 发送 /sync/pair-request。
  await a.manage('resume');
  await b.manage('resume');
  await a.devices('add', { device: b.device });

  const reqsBeforeRestart = await waitUntil(async () => {
    const snap = await b.devices('list');
    return snap.requests.some(r => r.deviceId === a.id) ? snap.requests : null;
  });
  assert.equal(reqsBeforeRestart[0].deviceId, a.id);

  // B 关闭并重启（globalPauseOnOpen）：入站设备请求已清空，不再残留。
  await b.restart();
  assert.deepEqual((await b.devices('list')).requests, []);

  // 2) B 恢复后接受配对 A，A 向 B 发出共享邀请，B 收到入站 pending 邀请。
  await b.manage('resume');
  await b.devices('add', { device: a.device });
  const [sentInvite] = await a.shares('invite', { deviceId: b.id, sharedId: a.current().sharedId });
  assert.equal(sentInvite.status, 'pending');
  assert.equal(sentInvite.queued, false);
  const bIncoming = await b.shares('list');
  assert.equal(bIncoming.length, 1);
  assert.equal(bIncoming[0].inviteId, sentInvite.inviteId);
  assert.equal(bIncoming[0].direction, 'in');
  assert.equal(bIncoming[0].status, 'pending');

  // 3) B 关闭/重启（globalPauseOnOpen）：入站 pending 共享邀请被清空（内存与磁盘均清理）。
  await b.restart();
  assert.deepEqual(await b.shares('list'), []);
  const diskShares = JSON.parse(fs.readFileSync(join(b.stateDir, 'sync-shares.json'), 'utf8'));
  assert.deepEqual(diskShares.rows, []);

  // 4) A 修改资料库展示名（displayName），并经历暂停→重连；双端恢复后自动重投并送达最新库名。
  await a.manage('pause');
  const regFile = join(a.stateDir, 'libraries.json');
  const regData = JSON.parse(fs.readFileSync(regFile, 'utf8'));
  regData.libraries[0].displayName = '更新后的展示库名';
  fs.writeFileSync(regFile, JSON.stringify(regData, null, 2), 'utf8');

  await b.manage('resume');
  await a.manage('resume');

  const redelivered = await waitUntil(async () => {
    const rows = await b.shares('list');
    return rows.find(r => r.inviteId === sentInvite.inviteId) ?? null;
  });
  assert.equal(redelivered.status, 'pending');
  assert.equal(redelivered.direction, 'in');
  assert.equal(redelivered.name, '更新后的展示库名');
});

// ---------------------------------------------------------------------------
// 3. Duplicate library name auto-suffixing (dedupeLibraryLabel / createLibraryAtPath)
// ---------------------------------------------------------------------------

// 依据 `md/对齐/00-总则与术语.md` 第 0.1 节第 10 项：重名从 (2) 起取首个可用编号，已有数字后缀则续号。
test('重名库自动追加 (2)/(3)/(4) 后缀，空文件夹直接使用、非空文件夹建子目录且不覆盖已有文件', t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'kn-lib-dedupe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const stateDir = join(root, 'state');
  const dataDir = join(root, 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // 1) dedupeLibraryLabel 覆盖 name/displayName 大小写冲突、磁盘目录冲突与 exceptId 排除。
  const mockRegistry = {
    schemaVersion: 2,
    activeId: 'default',
    libraries: [
      { id: 'default', sharedId: randomUUID(), name: 'Notes', createdAt: '2026-01-01T00:00:00.000Z' },
      {
        id: 'lib-1',
        sharedId: randomUUID(),
        name: 'FolderA',
        displayName: 'Notes(1)',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
  };
  const diskParent = join(root, 'disk-check');
  fs.mkdirSync(join(diskParent, 'Notes(2)'), { recursive: true });
  assert.equal(extra.dedupeLibraryLabel(mockRegistry, '  Unique  ', undefined, diskParent), 'Unique');
  assert.equal(extra.dedupeLibraryLabel(mockRegistry, 'notes', undefined, diskParent), 'notes(3)');
  assert.equal(extra.dedupeLibraryLabel(mockRegistry, 'Notes', 'default'), 'Notes');
  assert.equal(extra.dedupeLibraryLabel(mockRegistry, 'Notes(1)', 'lib-1'), 'Notes(1)');

  // 2) 选择空文件夹：直接使用该文件夹作为库根目录；若逻辑名撞车则自动给 displayName 追加后缀。
  const emptyDir = join(root, 'EmptyTarget');
  fs.mkdirSync(emptyDir);
  const direct = extra.createLibraryAtPath(stateDir, dataDir, 'Study', emptyDir, randomUUID()).created;
  assert.equal(direct.path, emptyDir);
  assert.equal(direct.name, 'EmptyTarget');
  assert.equal(direct.displayName, 'Study');
  assert.equal(fs.existsSync(join(emptyDir, '.kasaneri-identity.json')), true);
  assert.equal(fs.existsSync(join(emptyDir, 'library')), true);

  const emptyDir2 = join(root, 'EmptyTargetTwo');
  fs.mkdirSync(emptyDir2);
  const directDup = extra.createLibraryAtPath(stateDir, dataDir, 'Study', emptyDir2, randomUUID()).created;
  assert.equal(directDup.path, emptyDir2);
  assert.equal(directDup.name, 'EmptyTargetTwo');
  assert.equal(directDup.displayName, 'Study(2)');

  // 3) 选择非空文件夹：在其内部按库名建子目录；同名或撞目录时自动顺延 (2)/(3)/(4) 且绝不覆盖原文件。
  const nonEmptyDir = join(root, 'Workspace');
  fs.mkdirSync(nonEmptyDir);
  fs.writeFileSync(join(nonEmptyDir, 'existing.txt'), 'keep-root');

  const sub0 = extra.createLibraryAtPath(stateDir, dataDir, 'Deck', nonEmptyDir, randomUUID()).created;
  assert.equal(sub0.path, join(nonEmptyDir, 'Deck'));
  assert.equal(sub0.name, 'Deck');
  assert.equal(fs.readFileSync(join(nonEmptyDir, 'existing.txt'), 'utf8'), 'keep-root');

  const sub1 = extra.createLibraryAtPath(stateDir, dataDir, 'Deck', nonEmptyDir, randomUUID()).created;
  assert.equal(sub1.path, join(nonEmptyDir, 'Deck(2)'));
  assert.equal(sub1.name, 'Deck(2)');

  // 预占位磁盘上的 Deck(3)，验证自动跳过到 Deck(4) 且不损坏 Deck(3) 内文件。
  const occupied = join(nonEmptyDir, 'Deck(3)');
  fs.mkdirSync(occupied);
  fs.writeFileSync(join(occupied, 'keep.txt'), 'do-not-overwrite');

  const sub3 = extra.createLibraryAtPath(stateDir, dataDir, 'Deck', nonEmptyDir, randomUUID()).created;
  assert.equal(sub3.path, join(nonEmptyDir, 'Deck(4)'));
  assert.equal(sub3.name, 'Deck(4)');
  assert.equal(fs.readFileSync(join(occupied, 'keep.txt'), 'utf8'), 'do-not-overwrite');
});

// ---------------------------------------------------------------------------
// 4. Force sync metadata & fork resolution
// ---------------------------------------------------------------------------

test('distributeRestore：写入 initiatorName/createdAt 并合并 extraParents', async t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'kn-force-meta-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 }));

  const dir = join(root, 'library');
  const sharedId = randomUUID();
  const { repository: db } = await openLibraryV48(dir, join(root, 'upgrade'), Date.now());
  try {
    db.create({ kind: 'topic', title: 'MetaCard', content: 'body', parentId: db.ensureDefaultFolder() });
  } finally {
    db.close();
  }

  const extra1 = createHash('sha256').update('extra-parent-1').digest('hex');
  const extra2 = createHash('sha256').update('extra-parent-2').digest('hex');
  const createdAt = 1735000111222;
  const archive = await createArchive(dir, 'force');
  await unpackArchive(dir, archive.id, folder =>
    restoreSnapshot(
      folder,
      dir,
      async () => {},
      distributeRestore(sharedId, undefined, {
        initiatorName: '桌面发起端',
        createdAt,
        extraParents: [extra1, extra2, 'not-a-hash'],
      }),
    ),
  );

  const offer = JSON.parse(fs.readFileSync(join(dir, 'recovery.json'), 'utf8'));
  assert.equal(offer.force, true);
  assert.equal(offer.initiatorName, '桌面发起端');
  assert.equal(offer.createdAt, createdAt);
  assert.ok(offer.parents.includes(extra1));
  assert.ok(offer.parents.includes(extra2));
  assert.equal(offer.parents.includes('not-a-hash'), false);
  assert.equal(offer.parents.includes(offer.generation), false);
});

test('inspectRestore 不触发分叉暂停，pullRestore(adopt:true) 跨分叉校验摘要并应用，双端离线强制准确记录 forkInfo', { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'kn-force-adopt-fork-'));
  const secret = 'force-sync-secret';
  const cleanups = [];
  t.after(async () => {
    for (const fn of cleanups) await fn();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });

  const sharedId = randomUUID();
  const devA = randomUUID();
  const devB = randomUUID();
  const inviteId = randomUUID();
  const dirA = join(root, 'A', 'library');
  const dirB = join(root, 'B', 'library');
  const dirForkB = join(root, 'ForkB', 'library');

  const tA = 1735000123456;
  const tB = 1735000654321;

  async function initForced(dir, title, content, initiatorName, createdAt) {
    const { repository: db } = await openLibraryV48(dir, join(root, 'upgrade-' + basename(dirname(dir))), Date.now());
    let cardId;
    try {
      cardId = db.create({ kind: 'topic', title, content, parentId: db.ensureDefaultFolder() }).node.id;
      db.setSetting('syncDeviceName', initiatorName);
    } finally {
      db.close();
    }
    const prior = await createArchive(dir, 'force');
    await unpackArchive(dir, prior.id, folder =>
      restoreSnapshot(folder, dir, async () => {}, distributeRestore(sharedId, undefined, { initiatorName, createdAt })),
    );
    return { cardId, offer: JSON.parse(fs.readFileSync(join(dir, 'recovery.json'), 'utf8')) };
  }

  const stateA = await initForced(dirA, '来自A的卡片', 'A强制基线正文', '发起端A', tA);
  const stateB = await initForced(dirB, '来自B的旧卡', 'B旧基线正文', '发起端B', tB);
  const stateForkB = await initForced(dirForkB, '分叉B卡片', '分叉B正文', '分叉端B', tB);

  assert.notEqual(stateA.offer.generation, stateB.offer.generation);
  assert.equal(stateA.offer.parents.includes(stateB.offer.generation), false);
  assert.equal(stateA.offer.parents.includes(stateForkB.offer.generation), false);

  const readGeneration = dir => {
    const repo = new Repository(dir);
    try {
      return repo.getSetting('localRestoreGeneration');
    } finally {
      repo.close();
    }
  };

  let pausesA = 0;
  let pausesB = 0;
  const channelA = createRestoreChannel(
    () => dirA,
    async () => assert.fail('A 不应被覆盖'),
    err => assert.fail(String(err)),
    async () => {
      pausesA++;
    },
  );

  const appliedB = Promise.withResolvers();
  const channelB = createRestoreChannel(
    () => dirB,
    async (id, received) => {
      assert.equal(id, sharedId);
      assert.equal(received.offer.generation, stateA.offer.generation);
      await restoreSnapshot(received.folder, dirB, async () => {}, distributeRestore(id, received));
      appliedB.resolve(received.offer);
    },
    appliedB.reject,
    async () => {
      pausesB++;
    },
  );

  const verifyA = createSyncRequestVerifier(':memory:');
  const serverA = createSyncHttpServer({
    contentSync: true,
    requirePriorityScale: true,
    passphrase: () => secret,
    verify: verifyA,
    deviceId: devA,
    getVersion: () => 'test',
    waitForDatabase: async () => {},
    sharing: { allow: () => true, receive: () => ({}) },
    call: async action => {
      if (action === 'syncPriorityScale') return { scale: 'ascending-v1', generation: readGeneration(dirA) };
      throw Error('unexpected action: ' + action);
    },
    readRestore: channelA.read,
    promoteLegacyDecisions: async () => {},
    writeConflicts: async () => {},
    onError: err => assert.fail(String(err)),
  });
  serverA.listen(0, '127.0.0.1');
  await once(serverA, 'listening');
  cleanups.push(async () => {
    serverA.closeAllConnections();
    await new Promise(r => serverA.close(r));
    verifyA.close();
  });

  const addrA = '127.0.0.1:' + serverA.address().port;
  const routeBtoA = { sharedId, deviceId: devB, targetId: devA, inviteId };
  const callForDir = dir => async action => {
    if (action === 'syncPriorityScale') return { scale: 'ascending-v1', generation: readGeneration(dir) };
    throw Error('unexpected action: ' + action);
  };

  // (1) inspectRestore 探测在线对端的未合并 force offer：返回 { offer, bytes: '' }，且不触发 blockFork 或暂停。
  const inspected = await extra.inspectRestore(
    routeBtoA,
    addrA,
    secret,
    'test',
    callForDir(dirB),
    AbortSignal.timeout(8000),
    '发起端B',
  );
  assert.ok(inspected);
  assert.equal(inspected.bytes, '');
  assert.equal(inspected.offer.force, true);
  assert.equal(inspected.offer.generation, stateA.offer.generation);
  assert.equal(inspected.offer.initiatorName, '发起端A');
  assert.equal(inspected.offer.createdAt, tA);
  await new Promise(r => setImmediate(r));
  assert.equal(pausesA, 0);
  assert.equal(pausesB, 0);
  assert.equal(channelA.forkWarning(sharedId), undefined);
  assert.equal(channelA.forkInfo(sharedId), undefined);
  assert.equal(fs.existsSync(join(dirA, 'recovery-forks.json')), false);
  assert.equal(fs.existsSync(join(dirB, 'recovery-forks.json')), false);

  // (2) pullRestore(..., { adopt: true }) 即使 !offer.parents.includes(from)，仍校验摘要并应用对端基线，且不触发分叉暂停。
  const adopted = await extra.pullRestore(
    channelB.receive,
    routeBtoA,
    addrA,
    secret,
    'test',
    callForDir(dirB),
    AbortSignal.timeout(15000),
    () => {},
    { adopt: true, peerDeviceId: devA, peerName: '发起端A', localName: '发起端B' },
  );
  assert.equal(adopted, true);
  const appliedOffer = await appliedB.promise;
  assert.equal(appliedOffer.generation, stateA.offer.generation);
  assert.equal(pausesA, 0);
  assert.equal(pausesB, 0);
  assert.equal(fs.existsSync(join(dirA, 'recovery-forks.json')), false);
  assert.equal(fs.existsSync(join(dirB, 'recovery-forks.json')), false);

  const repoB = new Repository(dirB);
  try {
    assert.equal(repoB.getSetting('localRestoreGeneration'), stateA.offer.generation);
    assert.equal(repoB.getNode(stateA.cardId)?.content, 'A强制基线正文');
    assert.equal(repoB.getNode(stateB.cardId), null);
    assert.equal(repoB.getSetting('syncDeviceName'), '发起端B');
  } finally {
    repoB.close();
  }
  const copiedOfferB = JSON.parse(fs.readFileSync(join(dirB, 'recovery.json'), 'utf8'));
  assert.equal(copiedOfferB.initiatorName, '发起端A');
  assert.equal(copiedOfferB.createdAt, tA);

  // (3) 双端离线各自强制（不带 adopt）：触发双侧分叉记录，recovery-forks.json 保存 ids 与 meta，forkInfo 内存与磁盘读取一致。
  let pausesForkB = 0;
  const pausedA = Promise.withResolvers();
  const pausedForkB = Promise.withResolvers();
  const channelForkA = createRestoreChannel(
    () => dirA,
    async () => assert.fail('A 不应被覆盖'),
    err => assert.fail(String(err)),
    async id => {
      assert.equal(id, sharedId);
      pausedA.resolve();
    },
  );
  const channelForkB = createRestoreChannel(
    () => dirForkB,
    async () => assert.fail('ForkB 不应被覆盖'),
    err => assert.fail(String(err)),
    async id => {
      assert.equal(id, sharedId);
      pausesForkB++;
      pausedForkB.resolve();
    },
  );

  // 独立服务器挂接 channelForkA，便于观测 A 侧 pauseFork 与 recovery-forks.json。
  const verifyForkA = createSyncRequestVerifier(':memory:');
  const serverForkA = createSyncHttpServer({
    contentSync: true,
    requirePriorityScale: true,
    passphrase: () => secret,
    verify: verifyForkA,
    deviceId: devA,
    getVersion: () => 'test',
    waitForDatabase: async () => {},
    sharing: { allow: () => true, receive: () => ({}) },
    call: async action => {
      if (action === 'syncPriorityScale') return { scale: 'ascending-v1', generation: readGeneration(dirA) };
      throw Error('unexpected action: ' + action);
    },
    readRestore: channelForkA.read,
    promoteLegacyDecisions: async () => {},
    writeConflicts: async () => {},
    onError: err => assert.fail(String(err)),
  });
  serverForkA.listen(0, '127.0.0.1');
  await once(serverForkA, 'listening');
  cleanups.push(async () => {
    serverForkA.closeAllConnections();
    await new Promise(r => serverForkA.close(r));
    verifyForkA.close();
  });

  const addrForkA = '127.0.0.1:' + serverForkA.address().port;
  await assert.rejects(
    extra.pullRestore(
      channelForkB.receive,
      routeBtoA,
      addrForkA,
      secret,
      'test',
      callForDir(dirForkB),
      AbortSignal.timeout(15000),
      () => {},
      { peerDeviceId: devA, peerName: '对端A备注', localName: '分叉端B显示名' },
    ),
    /两端都发起过强制同步/,
  );
  await Promise.all([pausedA.promise, pausedForkB.promise]);
  assert.equal(pausesForkB, 1);

  // 校验 ForkB 磁盘 recovery-forks.json（ids 完整 + meta 含 peerName / peerDeviceId / at）。
  const forksOnB = JSON.parse(fs.readFileSync(join(dirForkB, 'recovery-forks.json'), 'utf8'));
  assert.deepEqual(forksOnB.ids, [stateA.offer.generation]);
  assert.deepEqual(forksOnB.meta[stateA.offer.generation], {
    peerName: '发起端A',
    peerDeviceId: devA,
    at: tA,
  });

  // 校验 A 侧磁盘 recovery-forks.json（ids 完整 + meta 含 peerName / peerDeviceId）。
  const forksOnA = JSON.parse(fs.readFileSync(join(dirA, 'recovery-forks.json'), 'utf8'));
  assert.deepEqual(forksOnA.ids, [stateForkB.offer.generation]);
  assert.deepEqual(forksOnA.meta[stateForkB.offer.generation], {
    peerName: '分叉端B显示名',
    peerDeviceId: devB,
  });

  // 校验 forkInfo(sharedId)：内存中与重新实例化从磁盘冷读完全一致。
  const expectedInfoB = {
    sharedId,
    generation: stateA.offer.generation,
    peerName: '发起端A',
    peerDeviceId: devA,
    at: tA,
  };
  assert.deepEqual(channelForkB.forkInfo(sharedId), expectedInfoB);

  const reloadedChannelB = createRestoreChannel(() => dirForkB, async () => {}, () => {});
  assert.deepEqual(reloadedChannelB.forkInfo(sharedId), expectedInfoB);
  assert.deepEqual(extra.knownForkDetails(dirForkB, sharedId, stateForkB.offer.generation), [
    { generation: stateA.offer.generation, peerName: '发起端A', peerDeviceId: devA, at: tA },
  ]);

  const reloadedChannelA = createRestoreChannel(() => dirA, async () => {}, () => {});
  assert.deepEqual(reloadedChannelA.forkInfo(sharedId), {
    sharedId,
    generation: stateForkB.offer.generation,
    peerName: '分叉端B显示名',
    peerDeviceId: devB,
  });
});

test('S08 inspectForceSync 三端全部基准：B C 不同代、同代双来源、仅 accepted 且非 queued', { timeout: 45000 }, async t => {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'kn-s08-inspect-'));
  const devA = randomUUID();
  const devB = randomUUID();
  const devC = randomUUID();
  const devD = randomUUID();
  const devE = randomUUID();
  const genB = createHash('sha256').update('S08-B').digest('hex');
  const genC = createHash('sha256').update('S08-C').digest('hex');
  const genD = createHash('sha256').update('S08-D').digest('hex');
  const digest = createHash('sha256').update('S08-snapshot').digest('hex');
  const tB = 1735000123456;
  const tC = 1735000654321;
  const stateDir = join(root, 'A', 'state');
  const dataDir = join(root, 'A', 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // esbuild 插件在内存里替换 inspectRestore，保留真实 createSyncService 与共享状态装配，无需 HTTP/构建 dist。
  const posix = path => path.replace(/\\/g, '/');
  const transportPath = posix(resolve(__dirname, '../src/sync/auth-transport/index.ts'));
  const deviceBookPath = posix(resolve(__dirname, '../src/sync/runtime/device-book.ts'));
  const inspectSource = `
export * from ${JSON.stringify(transportPath)};
export async function inspectRestore(route, base) {
  return globalThis.__S08_INSPECT__(route, base);
}
export async function verifyDevice() {
  return { deviceId: '', pendingSend: 0, pendingApply: 0 };
}
`;
  const stub = await build({
    stdin: {
      contents: `
        export { createSyncService } from './sync/runtime/index';
      `,
      resolveDir: resolve(__dirname, '../src'),
      loader: 'ts',
    },
    plugins: [
      {
        name: 's08-inspect-stub',
        setup(build) {
          const runtimeImporter = args => args.importer.replace(/\\/g, '/').includes('/sync/runtime/');
          build.onResolve({ filter: /^\.\.\/auth-transport$/ }, args =>
            runtimeImporter(args) ? { path: 's08-transport', namespace: 's08' } : undefined,
          );
          build.onResolve({ filter: /^\.\/device-book$/ }, args =>
            runtimeImporter(args) ? { path: 's08-device-book', namespace: 's08' } : undefined,
          );
          build.onLoad({ filter: /.*/, namespace: 's08' }, args => ({
            contents:
              args.path === 's08-device-book'
                ? `export * from ${JSON.stringify(deviceBookPath)};
export async function verifyDevice() { return { pendingSend: 0, pendingApply: 0 }; }
`
                : inspectSource,
            loader: 'ts',
            resolveDir: resolve(__dirname, '../src'),
          }));
        },
      },
    ],
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
    bundle: true,
    write: false,
  });
  const module = { exports: {} };
  const script = stub.outputFiles[0].text;
  new Function('require', 'module', 'exports', script)(require, module, module.exports);
  const { createSyncService: createStubbedService } = module.exports;

  let calls = [];
  globalThis.__S08_INSPECT__ = route => {
    calls.push(route.targetId);
    if (route.targetId === devB)
      return { offer: { sharedId: activeSharedId, parents: [genD], force: true, generation: genB, digest, initiatorName: '发起端B', createdAt: tB } };
    if (route.targetId === devC)
      return { offer: { sharedId: activeSharedId, parents: [null], force: true, generation: genC, digest, initiatorName: '发起端C', createdAt: tC } };
    return null;
  };
  t.after(async () => {
    delete globalThis.__S08_INSPECT__;
    await service.suspend();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });

  const alpha = createLibraryEntry(stateDir, dataDir, 'Alpha').created;
  setActiveLibrary(stateDir, alpha.id);
  const activeSharedId = readLibraryRegistry(stateDir).libraries.find(entry => entry.id === readLibraryRegistry(stateDir).activeId).sharedId;
  assert.equal(activeSharedId, alpha.sharedId);
  const sharing = createSharingHost({ stateDir, dataDir, baseDir: resolve('dist'), pick: async () => undefined, isBusy: () => false });
  const secret = 's08-secret';
  const serverProbe = net.createServer();
  serverProbe.listen(0, '127.0.0.1');
  await once(serverProbe, 'listening');
  const port = serverProbe.address().port;
  await new Promise(done => serverProbe.close(done));
  const localId = randomUUID();
  fs.writeFileSync(join(stateDir, 'sync-device-id'), localId, 'utf8');
  const portFor = (base, n) => '127.0.0.1:' + (base + n);
  const localBase = port;
  fs.writeFileSync(
    join(stateDir, 'sync-devices.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        devices: [devB, devC, devD, devE].map((deviceId, i) => ({
          deviceId,
          name: ['设备B', '设备C', '设备D', '设备E'][i],
          addresses: [portFor(localBase, i + 1)],
          paused: false,
          verifiedAt: Date.now(),
          lastAddress: portFor(localBase, i + 1),
        })),
        pins: [devB, devC, devD, devE].map((deviceId, i) => [portFor(localBase, i + 1), deviceId]),
      },
      null,
      2,
    ),
    'utf8',
  );
  const sharesFile = join(stateDir, 'sync-shares.json');
  const saveShares = rows =>
    fs.writeFileSync(sharesFile, JSON.stringify({ schemaVersion: 1, local: localId, rows }), 'utf8');
  // 仅 accepted 且非 queued 的 B、C 为有效目标；pending 的 D 与 queued 的 E 行必须忽略。
  saveShares([
    { inviteId: randomUUID(), sharedId: activeSharedId, deviceId: devB, name: 'Beta', status: 'accepted', direction: 'out', queued: false },
    { inviteId: randomUUID(), sharedId: activeSharedId, deviceId: devC, name: 'Gamma', status: 'accepted', direction: 'out', queued: false },
    { inviteId: randomUUID(), sharedId: activeSharedId, deviceId: devD, name: 'Delta', status: 'pending', direction: 'out', queued: true },
    { inviteId: randomUUID(), sharedId: activeSharedId, deviceId: devE, name: 'Epsilon', status: 'accepted', direction: 'out', queued: true },
  ]);
  const handlers = new Map();
  const service = createStubbedService({
    stateDir,
    dataDir,
    globalPauseOnOpen: false,
    sharing,
    restore: { lineage: async () => ({ generation: genD, parents: [genC] }) },
    contentSync: true,
    libraryId: () => readLibraryRegistry(stateDir).activeId,
    libraryRoot: () => readLibraryRegistry(stateDir).libraries.find(x => x.id === readLibraryRegistry(stateDir).activeId)?.path,
    isLibrarySyncEnabled: () => true,
    isMainWindow: s => s === 'main',
    isSyncWindow: s => s === 'manager',
    isEditingElsewhere: () => false,
    isDatabaseRunning: () => true,
    waitForDatabase: async () => {},
    getVersion: () => 'test',
    writeLog: () => {},
    call: async (action, payload) => {
      if (action === 'syncPriorityScale') return { scale: 'ascending-v1', generation: genD };
      if (action === 'settingGet') {
        if (payload.key === 'syncSettings') return { startEnabled: true, port, peers: [] };
        if (payload.key === 'syncSecret') return { pass: Buffer.from(secret).toString('base64') };
        if (payload.key === 'syncDeviceName') return '本机A';
        return null;
      }
      if (action === 'syncPendingCounts') return { dirty: 0, staged: 0, pending: 0 };
      if (action === 'syncSettingsConflicts' || action === 'syncConflictRecords') return [];
      if (action === 'syncIdsAll') return { ids: [], retiredIds: [] };
      if (action === 'syncReplayPending' || action === 'syncSettingsReceive') return { applied: [], conflicts: [] };
      if (action === 'syncContentList') return { ids: [], nextAfter: null };
      if (action === 'syncContentGc') return { versions: 0 };
      return [];
    },
  });
  service.registerIpc({ handle: (k, fn) => handlers.set(k, fn) });
  const invoke = (key, payload, sender = 'manager') => handlers.get('sync:' + key)({ sender }, payload);
  await service.loadSettings();
  await invoke('manage', { action: 'resume' });

  await service.suspend();
  await service.loadSettings();

  const info = await service.inspectForceSync(activeSharedId);
  assert.deepEqual(
    calls.slice().sort(),
    [devB, devC].sort(),
    '仅 accepted 且非 queued 的设备才被探测，pending 的 D 与 queued 的 E 行必须忽略',
  );
  const source = id => info.conflicts.find(c => c.generation === id).sources[0];
  assert.equal(source(genB).relation, 'remoteAhead');
  assert.deepEqual(source(genB).commonGenerations, [genD]);
  assert.equal(source(genC).relation, 'localAhead');
  assert.deepEqual(source(genC).commonGenerations, [genC]);
  const sortedConflicts = (info.conflicts ?? []).slice().sort((a, b) => a.generation.localeCompare(b.generation));
  assert.deepEqual(
    sortedConflicts.map(c => ({
      generation: c.generation,
      peerName: c.peerName,
      digest: c.digest,
      online: c.online,
      at: c.at,
      sourceIds: c.sources.map(s => s.peerDeviceId).sort(),
    })),
    [
      { generation: genB, peerName: '发起端B', digest, online: true, at: tB, sourceIds: [devB] },
      { generation: genC, peerName: '发起端C', digest, online: true, at: tC, sourceIds: [devC] },
    ].sort((a, b) => a.generation.localeCompare(b.generation)),
  );
  // 同一代次的两个来源合并为一项，保留两个设备且不去重丢失来源。
  calls = [];
  globalThis.__S08_INSPECT__ = route => {
    calls.push(route.targetId);
    return { offer: { sharedId: activeSharedId, parents: [genD], force: true, generation: genB, digest, initiatorName: '发起端B', createdAt: tB } };
  };
  const same = await service.inspectForceSync(activeSharedId);
  assert.deepEqual(calls.slice().sort(), [devB, devC].sort());
  assert.equal(same.conflicts.length, 1);
  assert.equal(same.conflicts[0].generation, genB);
  assert.deepEqual(same.conflicts[0].sources.map(s => s.peerDeviceId).sort(), [devB, devC].sort());
  assert.notEqual(same.conflicts[0].generation, genD);
});
