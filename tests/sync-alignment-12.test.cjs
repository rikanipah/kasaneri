'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const esbuild = require('esbuild');

const root = path.resolve(__dirname, '..');
const {
  createSyncHttpServer,
  createSyncRequestVerifier,
} = require('../dist/storage-test.cjs');

function loadTs(relPath) {
  const built = esbuild.buildSync({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    write: false,
    format: 'cjs',
    platform: 'node',
    target: ['node20'],
    external: ['electron', 'better-sqlite3'],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__dirname', '__filename', built.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
    path.dirname(path.join(root, relPath)),
    path.join(root, relPath),
  );
  return mod.exports;
}

const { createDeviceBook, verifyDevice } = loadTs('src/sync/runtime/device-book.ts');
const { packDirectoryToZipStream, unpackZipToDirectoryStream } = loadTs('src/app/zip-stream.ts');
const { deviceHeaderStatus, remotePendingText } = loadTs('src/ui/preferences/sync-overview/connections.ts');

test('项 5：PC 源码与文案零 Tailscale 字符串，sync.html 与 connections.ts 彻底移除 #peerEditor 旧入口', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'ui', 'sync.html'), 'utf8');
  assert.equal(html.includes('peerEditor'), false);
  assert.equal(html.includes('peerForm'), false);
  assert.equal(html.includes('peerAddresses'), false);
  assert.equal(html.includes('id="peers"'), false);
  assert.ok(html.includes('id="forceModalProgress"'), 'forceConfirmModal 须包含真实进度条');

  const conn = fs.readFileSync(path.join(root, 'src', 'ui', 'preferences', 'sync-overview', 'connections.ts'), 'utf8');
  assert.equal(conn.includes('editConnections'), false);
  assert.equal(conn.includes('renderConnections'), false);
  assert.equal(conn.includes('peerEditor'), false);

  const walk = dir => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else if (/\.(ts|html)$/.test(ent.name)) out.push(full);
    }
    return out;
  };
  const hits = walk(path.join(root, 'src')).filter(f => /Tailscale/i.test(fs.readFileSync(f, 'utf8')));
  assert.deepEqual(hits, [], `不应残留 Tailscale 字符串：${hits.join(', ')}`);
});

test('项 3：PC createDeviceBook 移除设备或删除旧地址时释放对应 address pin，未删除地址继续锁定', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-pin-release-'));
  try {
    const localId = crypto.randomUUID();
    const peerA = crypto.randomUUID();
    const peerB = crypto.randomUUID();
    const book = createDeviceBook(dir, localId);
    book.replace([
      {
        deviceId: peerA,
        name: 'Device A',
        addresses: ['192.168.1.10:38641', '192.168.1.11:38641'],
        paused: false,
        verifiedAt: Date.now(),
        lastAddress: '192.168.1.10:38641',
      },
    ]);
    assert.equal(book.pinnedId('192.168.1.10:38641'), peerA);
    assert.equal(book.pinnedId('192.168.1.11:38641'), peerA);

    book.replace([
      {
        deviceId: peerA,
        name: 'Device A',
        addresses: ['192.168.1.10:38641'],
        paused: false,
        verifiedAt: Date.now(),
        lastAddress: '192.168.1.10:38641',
      },
    ]);
    assert.equal(book.pinnedId('192.168.1.11:38641'), undefined);
    assert.equal(book.pinnedId('192.168.1.10:38641'), peerA);

    // 新设备使用被释放的旧地址成功，使用仍绑定的地址失败
    assert.throws(() => {
      book.replace([
        ...book.list(),
        {
          deviceId: peerB,
          name: 'Device B',
          addresses: ['192.168.1.10:38641'],
          paused: false,
          verifiedAt: Date.now(),
          lastAddress: '192.168.1.10:38641',
        },
      ]);
    });
    book.replace([
      ...book.list(),
      {
        deviceId: peerB,
        name: 'Device B',
        addresses: ['192.168.1.11:38641'],
        paused: false,
        verifiedAt: Date.now(),
        lastAddress: '192.168.1.11:38641',
      },
    ]);
    assert.equal(book.pinnedId('192.168.1.11:38641'), peerB);

    // 移除设备 A 后彻底释放其地址 pin
    book.replace(book.list().filter(d => d.deviceId !== peerA));
    assert.equal(book.pinnedId('192.168.1.10:38641'), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('项 6：PC /sync/health 返回真实 pendingSend / pendingApply，verifyDevice 正确解析且未上报时不伪造 0', async () => {
  const secret = 'sync-align-secret-123';
  const serverId = crypto.randomUUID();
  let pending = { pendingSend: 7, pendingApply: 2 };
  const server = createSyncHttpServer({
    passphrase: () => secret,
    verify: createSyncRequestVerifier(':memory:'),
    waitForDatabase: async () => {},
    call: async () => null,
    getVersion: () => '0.10.0',
    deviceId: serverId,
    promoteLegacyDecisions: async () => {},
    writeConflicts: async () => {},
    pendingSummary: () => pending,
    onError: () => {},
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const ctrl = new AbortController();
    const info1 = await verifyDevice(`127.0.0.1:${port}`, serverId, secret, ctrl.signal);
    assert.equal(info1.pendingSend, 7);
    assert.equal(info1.pendingApply, 2);

    pending = undefined;
    const info2 = await verifyDevice(`127.0.0.1:${port}`, serverId, secret, ctrl.signal);
    assert.equal(info2.pendingSend, undefined);
    assert.equal(info2.pendingApply, undefined);

    // 校验四态头部收敛与对端待发送/待应用格式化
    const dev = {
      deviceId: serverId,
      name: 'Peer',
      addresses: [`127.0.0.1:${port}`],
      paused: false,
      verifiedAt: 1000,
      lastAddress: `127.0.0.1:${port}`,
      probes: [{ address: `127.0.0.1:${port}`, ok: true, at: 1000, ms: 5, message: '连接正常 · 5 ms', pendingSend: 7, pendingApply: 2 }],
    };
    const baseState = { paused: false, status: { peers: [], running: false, activePeer: '' } };
    assert.equal(deviceHeaderStatus(baseState, dev, 1500).title, '已连接');
    const runningState = { ...baseState, status: { ...baseState.status, running: true, activePeer: dev.addresses[0] } };
    assert.equal(deviceHeaderStatus(runningState, dev, 1500).title, '已连接');
    assert.equal(deviceHeaderStatus({ ...runningState, status: { ...runningState.status, transfers: 1 } }, dev, 1500).title, '同步中');
    assert.equal(deviceHeaderStatus(baseState, { ...dev, paused: true }, 1500).title, '已暂停');
    assert.equal(deviceHeaderStatus(baseState, { ...dev, probing: true, probes: [] }, 1500).title, '未连接');
    assert.equal(remotePendingText(dev, baseState, 1500), '7 / 2');
    assert.equal(remotePendingText({ ...dev, probes: [{ address: dev.addresses[0], ok: true, at: 1000, message: 'ok' }] }, baseState, 1500), '未知');
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('项 12：packDirectoryToZipStream / unpackZipToDirectoryStream 实时进度回调与已压缩媒体免重复压缩', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kn-zip-progress-'));
  try {
    const src = path.join(dir, 'src');
    const out = path.join(dir, 'out');
    const zip = path.join(dir, 'bundle.zip');
    fs.mkdirSync(path.join(src, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(src, 'note.txt'), 'hello kasaneri '.repeat(2000), 'utf8');
    fs.writeFileSync(path.join(src, 'assets', 'sample.pdf'), crypto.randomBytes(128 * 1024));
    fs.writeFileSync(path.join(src, 'assets', 'photo.png'), crypto.randomBytes(64 * 1024));

    const packEvents = [];
    await packDirectoryToZipStream(src, zip, {
      onProgress: p => packEvents.push({ ...p }),
    });
    assert.ok(packEvents.length >= 2, '打包须触发至少起止进度回调');
    assert.equal(packEvents.at(-1).doneFiles, 3);
    assert.equal(packEvents.at(-1).totalFiles, 3);
    assert.equal(packEvents.at(-1).doneBytes, packEvents.at(-1).totalBytes);

    const unpackEvents = [];
    await unpackZipToDirectoryStream(zip, out, undefined, p => unpackEvents.push({ ...p }));
    assert.ok(unpackEvents.length >= 1, '解包须触发进度回调');
    assert.equal(unpackEvents.at(-1).doneFiles, 3);
    assert.deepEqual(
      fs.readFileSync(path.join(out, 'assets', 'sample.pdf')),
      fs.readFileSync(path.join(src, 'assets', 'sample.pdf')),
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
