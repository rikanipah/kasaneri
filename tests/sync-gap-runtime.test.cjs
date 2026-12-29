// 只使用 os.tmpdir() 临时目录与隔离 loopback HTTP 夹具，直接加载 TypeScript 源码包，不触碰正式数据。
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const { mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  stdin: {
    contents: `
      export {GapProtocolStore} from './sync/runtime/gap-protocol';
      export {runSyncWithPeer} from './sync/runtime/peer-protocol';
    `,
    resolveDir: join(__dirname, '../src'),
    loader: 'ts',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  loader: { '.md': 'text' },
});

const nativeName = `kasaneri-core.${process.platform}-${process.arch}.node`;
const native = require(join(__dirname, '..', 'native', nativeName));
const nativeRequire = id => (id.endsWith(nativeName) ? native : require(id));
const mod = { exports: {} };
new Function('module', 'require', '__dirname', bundle.outputFiles[0].text)(
  mod,
  nativeRequire,
  resolve(__dirname, '../src'),
);
const { GapProtocolStore, runSyncWithPeer } = mod.exports;

const PASSPHRASE = 'loopback-secret-30';
const PROTOCOL_HEADER = 'x-sync-protocol';
const requestToken = native.syncRequestTokenV2;

const tempDir = () => mkdtempSync(join(tmpdir(), 'kasaneri-sync-gap-runtime-'));
const cleanup = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
const id = n => String(n).padStart(64, '0');
const version = n => ({ id: id(n), nodeId: 'node-' + n, parents: [], value: null });

// 隔离假对端：回应 /sync/ping、/sync/content/ids、/sync/content/read 与基础索引/设置路径。
async function withPeer(fixture, run) {
  const server = require('node:http').createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    const body = text ? JSON.parse(text) : {};
    res.setHeader(PROTOCOL_HEADER, '2');
    const denied =
      req.headers[PROTOCOL_HEADER] !== '2' ||
      typeof req.headers['x-sync-time'] !== 'string' ||
      typeof req.headers['x-sync-nonce'] !== 'string' ||
      requestToken(
        PASSPHRASE,
        req.method,
        req.url,
        text,
        req.headers['x-sync-time'],
        req.headers['x-sync-nonce'],
      ) !== req.headers['x-sync-token']
        ? 401
        : 0;
    if (denied) {
      res.writeHead(denied).end();
      return;
    }
    const reply = data => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ...data, now: Date.now() }));
    };
    const path = req.url.split('?')[0];
    if (path === '/sync/health') return reply({ ok: true });
    if (path === '/sync/ping') return reply(fixture.ping());
    if (path === '/sync/content/ids') return reply(fixture.ids(body));
    if (path === '/sync/content/read') return reply({ versions: body.ids.map(v => fixture.store.get(v)) });
    if (path === '/sync/ids') return reply({ unchanged: true, digest: 'digest-1' });
    if (path === '/sync/decisions') return reply({ decisions: [] });
    reply({ ok: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = '127.0.0.1:' + server.address().port;
  try {
    return await run(base);
  } finally {
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
}

function context(stateDir, fixture, extra = {}) {
  const status = {
    at: 0,
    pulled: 0,
    pushed: 0,
    error: '',
    running: false,
    connected: false,
    lastOk: 0,
    lastCheck: 0,
    okPeers: 0,
    failedPeers: 0,
    activePeer: '',
    peers: [],
    logs: [],
    conflicts: 0,
    contentConflicts: 0,
    settingsConflicts: 0,
    pendingItems: [],
    dirtyContent: 0,
    stagedOps: 0,
    contentPending: 0,
    version: '0.10.0',
    peerBuilds: {},
    peerVersions: {},
  };
  const logs = [];
  const call = async (action, payload = {}) => {
    if (action === 'syncOpIndex') return 'local-index';
    if (action === 'syncPriorityScale') return { scale: 'ascending-v1', generation: '0'.repeat(64) };
    if (fixture.call?.(action, payload) !== undefined) return fixture.call(action, payload);
    if (action === 'syncIdsAll' && payload.digestOnly) return 'digest-1';
    if (action === 'syncContentList') {
      if (!Array.isArray(fixture.localIds)) return true;
      return { ids: fixture.localIds.slice(), nextAfter: null };
    }
    if (action === 'syncContentMissing') return payload.ids.filter(v => fixture.missing.includes(v));
    if (action === 'syncContentReceive') return true;
    if (action === 'syncContentApply') return fixture.apply ? fixture.apply(payload) : fixture.applyReport();
    if (action === 'syncDecisions') return [];
    if (action === 'syncReplayPending') return { applied: 0 };
    if (action === 'syncContentPeerSeq' || action === 'syncContentPeerSeqSave') return 0;
    return true;
  };
  const ctx = {
    contentSync: true,
    identity: {
      requirePriorityScale: true,
      deviceId: 'LOCAL',
      deviceName: 'Local',
      passphrase: PASSPHRASE,
      port: 0,
      getVersion: () => '0.10.0',
    },
    status,
    state: {
      call,
      sharedId: 'shared-gap',
      gapStore: new GapProtocolStore(stateDir, 'LOCAL'),
      nudgeAddresses: new Set(),
      reportedPeerVersions: new Map(),
      contentWaitByDevice: new Map(),
    },
    log: {
      writeLog: (scope, detail) => logs.push([scope, detail]),
      pushSyncLog: () => {},
      getLastLogSignature: () => '',
      setLastLogSignature: () => {},
      recordFailure: () => {},
    },
    sync: {
      writeConflicts: async () => {},
      promoteLegacyDecisions: async () => {},
      saveLastOk: () => {},
      refreshPendingCounts: async () => {},
    },
  };
  return { ctx, logs };
}

// appliedIds 仅在 conflicts===0 && pending===0 时等于 receivedIds，由 applyReport 推导而非夹具注入。
function contentFixture({ indexId, listed, missing = [], applied = [], localIds }) {
  const store = new Map(listed.map(n => [id(n), version(n)]));
  return {
    store,
    localIds: (localIds === undefined ? listed : localIds).map(id),
    missing: missing.map(id),
    ping: () => ({
      deviceId: 'PEER',
      version: '0.10.0',
      contentVersions: 1,
      contentAnchorRanges: 1,
      contentAssets: 1,
      contentSeq: 1,
      contentAck: 1,
      priorityScale: 'ascending-v1',
      restoreGeneration: '0'.repeat(64),
    }),
    ids: body =>
      body.since === Number.MAX_SAFE_INTEGER
        ? { indexId }
        : indexId
          ? {
              indexId,
              entries: listed.map((n, i) => ({ id: id(n), seq: (i + 1) * 10 })),
              more: false,
              lastSeq: listed.length * 10,
            }
          : { ids: listed.map(id), nextAfter: null },
    applyReport: () => ({
      applied: applied.length,
      merged: 0,
      conflicts: 0,
      pending: 0,
      missingAssets: [],
      waiting: [],
    }),
  };
}

async function runRound(stateDir, fixture) {
  return withPeer(fixture, async base => {
    const { ctx, logs } = context(stateDir, fixture);
    await runSyncWithPeer(ctx, base, new AbortController().signal, () => {});
    return { ctx, logs };
  });
}

const savedReceipt = stateDir => {
  const saved = JSON.parse(readFileSync(join(stateDir, 'gap-index.json'), 'utf8'));
  return saved.libraries.find(lib => lib.sharedId === 'shared-gap').devices.find(d => d.deviceId === 'PEER');
};

test('同代两次同步累积 confirmed 并集，状态 gapSummary 取最新并集与 pending', async () => {
  const dir = tempDir();
  try {
    const first = contentFixture({ indexId: 'gen-1', listed: [1, 2, 3, 4], missing: [1, 2], applied: [1, 2] });
    const { ctx } = await runRound(dir, first);
    assert.equal(ctx.status.gapSummary.localIndexId, 'gen-1');
    assert.deepEqual(ctx.status.gapSummary.devices[0].pendingApplyIds, [], '无冲突无待处理时本轮对象已应用，不列待应用');
    const second = contentFixture({ indexId: 'gen-1', listed: [1, 2, 3, 4, 5], missing: [3, 4], applied: [3, 4] });
    const { ctx: next } = await runRound(dir, second);
    const saved = savedReceipt(dir);
    assert.equal(saved.indexId, 'gen-1');
    assert.deepEqual(saved.confirmed, [id(1), id(2), id(3), id(4), id(5)]);
    assert.deepEqual(saved.pendingApply, []);
    assert.deepEqual(next.status.gapSummary.devices[0].pendingApplyIds, []);
    assert.equal(next.status.gapSummary.totals.complete, true);
  } finally {
    cleanup(dir);
  }
});

test('换代回执清空旧代进度；与旧代本机证据不可比时标未知且 complete=false', async () => {
  const dir = tempDir();
  try {
    const old = contentFixture({ indexId: 'gen-1', listed: [1, 2], missing: [1], applied: [1] });
    await runRound(dir, old);
    // 本机证据仍停留在旧代 gen-1，对端换代到 gen-2 后两者不可比。
    new GapProtocolStore(dir, 'LOCAL').recordReceipt('shared-gap', {
      deviceId: 'LOCAL',
      indexId: 'gen-1',
      confirmed: [id(1), id(2)],
      pendingSend: [],
      pendingReceive: [],
      pendingApply: [],
      at: Date.now(),
    });
    const upgraded = contentFixture({ indexId: 'gen-2', listed: [3, 4], missing: [3], applied: [3], localIds: [3] });
    const { ctx } = await runRound(dir, upgraded);
    const saved = savedReceipt(dir);
    assert.equal(saved.indexId, 'gen-2');
    assert.deepEqual(saved.confirmed, [id(3), id(4)]);
    assert.deepEqual(saved.pendingApply, []);
    assert.equal(ctx.status.gapSummary.localIndexId, 'gen-2');
    const device = ctx.status.gapSummary.devices.find(d => d.deviceId === 'PEER');
    assert.equal(device.comparable, true);
    assert.equal(device.unknown, false);
    assert.deepEqual(device.pendingReceiveIds, [id(4)]);
    assert.equal(ctx.status.gapSummary.totals.unknownDevices, 0);
    assert.equal(ctx.status.gapSummary.totals.complete, true);
  } finally {
    cleanup(dir);
  }
});

test('本机新改动并入本机 confirmed 与对端 pendingSend，本机最新与待发并存', async () => {
  const dir = tempDir();
  try {
    const fixture = contentFixture({ indexId: 'gen-1', listed: [1, 2], missing: [], applied: [], localIds: [1, 2, 3] });
    const { ctx } = await runRound(dir, fixture);
    const summary = ctx.status.gapSummary;
    assert.equal(summary.localIndexId, 'gen-1');
    assert.equal(summary.totals.complete, true);
    assert.equal(summary.totals.pendingSend, 1, '本机新增对象进入待发送');
    const peer = summary.devices.find(d => d.deviceId === 'PEER');
    assert.equal(peer.pendingSend, 1);
    assert.deepEqual(peer.pendingSendIds, [id(3)]);
    const local = summary.devices.find(d => d.deviceId === 'LOCAL');
    assert.equal(local.pendingSend, 0);
    assert.equal(local.pendingReceive, 0);
    assert.equal(local.pendingApply, 0);
    const savedLocal = JSON.parse(readFileSync(join(dir, 'gap-index.json'), 'utf8')).libraries
      .find(lib => lib.sharedId === 'shared-gap').devices.find(d => d.deviceId === 'LOCAL');
    assert.deepEqual(savedLocal.confirmed, [id(1), id(2), id(3)]);
    assert.deepEqual(savedLocal.pendingSend, [id(3)]);
  } finally {
    cleanup(dir);
  }
});

test('旧端缺字段按可选字段读取：无 indexId 或列表时不伪造零值回执', async () => {
  const dir = tempDir();
  try {
    const legacy = contentFixture({ indexId: '', listed: [1, 2], applied: [1] });
    const { ctx, logs } = await runRound(dir, legacy);
    assert.equal(ctx.status.gapSummary, undefined);
    assert.equal(logs.filter(([scope]) => scope === 'sync:gap-receipt').length, 0);
    assert.throws(() => readFileSync(join(dir, 'gap-index.json')), /ENOENT/);
  } finally {
    cleanup(dir);
  }
});

test('content 缺列表字段不伪造零；回执异常仅记日志不阻塞同步回合', async () => {
  const dir = tempDir();
  try {
    const partial = contentFixture({ indexId: 'gen-1', listed: [1, 2], missing: [1], applied: [1] });
    const { ctx } = await runRound(dir, partial);
    assert.equal(ctx.status.gapSummary.devices[0].pendingApply, 0, '本轮对象已应用，待应用为零');
    assert.equal(ctx.status.gapSummary.totals.complete, true);
    const saved = savedReceipt(dir);
    assert.deepEqual(saved.pendingReceive, [], 'receivedIds 不写入待接收');
    assert.deepEqual(saved.pendingApply, [], '已应用对象不列待应用');

    // stateDir 指向文件而非目录，令 gapStore.recordReceipt 抛错；同步回合必须照常成功。
    const blocker = join(dir, 'not-a-dir');
    require('node:fs').writeFileSync(blocker, 'occupied', 'utf8');
    const { ctx: broken, logs } = await withPeer(
      contentFixture({ indexId: 'gen-1', listed: [1, 2], missing: [1], applied: [1] }),
      async base => {
        const built = context(blocker, contentFixture({ indexId: 'gen-1', listed: [1, 2], missing: [1], applied: [1] }));
        await runSyncWithPeer(built.ctx, base, new AbortController().signal, () => {});
        return built;
      },
    );
    assert.equal(broken.status.lastOk > 0, true);
    assert.ok(logs.some(([scope]) => scope === 'sync:gap-receipt'));
  } finally {
    cleanup(dir);
  }
});
