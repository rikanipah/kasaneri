/** 回归：adoptForceSync 多地址仅在网络不可达时回退，导入/落库失败原样抛出且不换地址重做。 */
const assert = require('node:assert/strict');
const { test, before } = require('node:test');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const { join, resolve } = require('node:path');
const { build } = require('esbuild');

const posix = value => value.replace(/\\/g, '/');
const transportPath = posix(resolve(__dirname, '../src/sync/auth-transport/index.ts'));

let createSyncService;
// 只替换 ../auth-transport 的 pullRestore；其余导出保留真实实现，避免触碰 HTTP 与构建产物。
before(async () => {
  const stub = await build({
    stdin: {
      contents: `export { createSyncService } from './sync/runtime/index';`,
      resolveDir: resolve(__dirname, '../src'),
      loader: 'ts',
    },
    plugins: [
      {
        name: 'adopt-transport-stub',
        setup(build) {
          build.onResolve({ filter: /^\.\.\/auth-transport$/ }, args =>
            posix(args.importer).includes('/sync/runtime/') ? { path: 'adopt-transport', namespace: 'adopt' } : undefined,
          );
          build.onLoad({ filter: /.*/, namespace: 'adopt' }, () => ({
            contents: `export * from ${JSON.stringify(transportPath)};
export async function pullRestore(...args) {
  return globalThis.__ADOPT_PULL__(...args);
}
`,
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
  const loaded = { exports: {} };
  new Function('require', 'module', 'exports', stub.outputFiles[0].text)(require, loaded, loaded.exports);
  createSyncService = loaded.exports.createSyncService;
});

const networkError = code => Object.assign(new TypeError('fetch failed'), { cause: { code } });

function setup(t) {
  const root = fs.mkdtempSync(join(os.tmpdir(), 'kn-adopt-errors-'));
  const stateDir = join(root, 'state');
  const dataDir = join(root, 'data');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  const localId = randomUUID();
  const sharedId = randomUUID();
  const devA = randomUUID();
  const devB = randomUUID();
  const addrA1 = '127.0.0.1:41001';
  const addrA2 = '127.0.0.1:41002';
  const addrB1 = '127.0.0.1:41003';
  fs.writeFileSync(join(stateDir, 'sync-device-id'), localId, 'utf8');
  fs.writeFileSync(
    join(stateDir, 'sync-devices.json'),
    JSON.stringify({
      schemaVersion: 1,
      devices: [
        {
          deviceId: devA,
          name: '设备A',
          addresses: [addrA1, addrA2],
          paused: false,
          verifiedAt: Date.now(),
          lastAddress: addrA1,
        },
        {
          deviceId: devB,
          name: '设备B',
          addresses: [addrB1],
          paused: false,
          verifiedAt: Date.now(),
          lastAddress: addrB1,
        },
      ],
      pins: [
        [addrA1, devA],
        [addrA2, devA],
        [addrB1, devB],
      ],
    }),
    'utf8',
  );
  fs.writeFileSync(
    join(stateDir, 'sync-shares.json'),
    JSON.stringify({
      schemaVersion: 1,
      local: localId,
      rows: [
        { inviteId: randomUUID(), sharedId, deviceId: devA, name: '库', status: 'accepted', direction: 'out', queued: false },
        { inviteId: randomUUID(), sharedId, deviceId: devB, name: '库', status: 'accepted', direction: 'out', queued: false },
      ],
    }),
    'utf8',
  );
  const sharing = {
    registry: () => ({ activeId: 'lib', libraries: [{ id: 'lib', sharedId, name: '库', path: join(dataDir, 'lib') }] }),
    pick: async () => undefined,
    create: async () => {},
    check: () => {},
  };
  const service = createSyncService({
    stateDir,
    dataDir,
    sharing,
    libraryId: () => 'lib',
    restore: { receive: async () => true },
    isMainWindow: () => true,
    isSyncWindow: () => false,
    isEditingElsewhere: () => false,
    isDatabaseRunning: () => true,
    waitForDatabase: async () => {},
    getVersion: () => 'test',
    writeLog: () => {},
    call: async () => null,
  });
  t.after(() => {
    delete globalThis.__ADOPT_PULL__;
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  return { service, sharedId, devA, devB, addrA1, addrA2, addrB1 };
}

function forbidNetwork(t) {
  for (const [target, method] of [
    [globalThis, 'fetch'],
    [require('node:net').Server.prototype, 'listen'],
    [require('node:net').Socket.prototype, 'connect'],
    [require('node:dgram'), 'createSocket'],
    [require('node:dns'), 'lookup'],
    [require('node:dns').promises, 'lookup'],
  ])
    t.mock.method(target, method, () => {
      throw Error('禁止真实联网：' + method);
    });
}

test('adoptForceSync 多地址：首个地址导入失败不被后续网络错误掩盖，且不换地址重试', async t => {
  forbidNetwork(t);
  const ctx = setup(t);
  const calls = [];
  globalThis.__ADOPT_PULL__ = async (_receive, _route, address) => {
    calls.push(address);
    if (address === ctx.addrA1) throw Error('快照摘要校验失败');
    throw networkError('ECONNREFUSED');
  };
  await assert.rejects(ctx.service.adoptForceSync(ctx.sharedId, ctx.devA), /快照摘要校验失败/);
  assert.deepEqual(calls, [ctx.addrA1]);
});

test('adoptForceSync 多地址：网络不可达回退后遇到导入失败，抛出导入失败而非网络错误', async t => {
  forbidNetwork(t);
  const ctx = setup(t);
  const calls = [];
  globalThis.__ADOPT_PULL__ = async (_receive, _route, address) => {
    calls.push(address);
    if (address === ctx.addrA1) throw networkError('ECONNREFUSED');
    throw Error('所选基准已变化，请重新核对。');
  };
  await assert.rejects(ctx.service.adoptForceSync(ctx.sharedId, ctx.devA), /所选基准已变化，请重新核对。/);
  assert.deepEqual(calls, [ctx.addrA1, ctx.addrA2]);
});

test('adoptForceSync 落库失败后不换地址重做，即使错误带网络形态 cause', async t => {
  forbidNetwork(t);
  const ctx = setup(t);
  const calls = [];
  globalThis.__ADOPT_PULL__ = async (_receive, _route, address, _secret, _version, _call, _signal, check) => {
    calls.push(address);
    check(true);
    throw Object.assign(Error('数据库写入失败'), { cause: { code: 'ECONNRESET' } });
  };
  await assert.rejects(ctx.service.adoptForceSync(ctx.sharedId, ctx.devA), /数据库写入失败/);
  assert.deepEqual(calls, [ctx.addrA1]);
});

test('adoptForceSync 非网络错误（HTTP/恢复记录冲突）立即抛出且不换地址', async t => {
  forbidNetwork(t);
  const ctx = setup(t);
  const calls = [];
  globalThis.__ADOPT_PULL__ = async (_receive, _route, address) => {
    calls.push(address);
    throw Object.assign(Error('两端整库恢复记录不同，已暂停同步。请核对两端使用的快照和恢复次数。'), {
      status: 428,
      path: '/sync/restore/block',
    });
  };
  await assert.rejects(
    ctx.service.adoptForceSync(ctx.sharedId, ctx.devA),
    /两端整库恢复记录不同，已暂停同步。请核对两端使用的快照和恢复次数。/,
  );
  assert.deepEqual(calls, [ctx.addrA1]);
});

test('adoptForceSync 仅在网络不可达时回退到下一地址并成功', async t => {
  forbidNetwork(t);
  const ctx = setup(t);
  const calls = [];
  globalThis.__ADOPT_PULL__ = async (_receive, _route, address, _secret, _version, _call, _signal, check) => {
    calls.push(address);
    if (address === ctx.addrA1) throw networkError('ECONNREFUSED');
    check(false);
    return true;
  };
  assert.equal(await ctx.service.adoptForceSync(ctx.sharedId, ctx.devA), true);
  assert.deepEqual(calls, [ctx.addrA1, ctx.addrA2]);

  calls.length = 0;
  globalThis.__ADOPT_PULL__ = async (_receive, _route, address) => {
    calls.push(address);
    if (address === ctx.addrA1) throw Object.assign(Error('连接超时'), { name: 'TimeoutError' });
    return true;
  };
  assert.equal(await ctx.service.adoptForceSync(ctx.sharedId, ctx.devA), true);
  assert.deepEqual(calls, [ctx.addrA1, ctx.addrA2]);
});

test('adoptForceSync 全部地址网络不可达时提示对端离线', async t => {
  forbidNetwork(t);
  const ctx = setup(t);
  const calls = [];
  globalThis.__ADOPT_PULL__ = async (_receive, _route, address) => {
    calls.push(address);
    throw networkError('ECONNREFUSED');
  };
  await assert.rejects(ctx.service.adoptForceSync(ctx.sharedId, ctx.devA), /无法从对端拉取强制同步数据/);
  assert.deepEqual(calls, [ctx.addrA1, ctx.addrA2]);
});
