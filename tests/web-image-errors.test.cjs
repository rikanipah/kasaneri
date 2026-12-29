// 在内存中替换网络和代理环境，实测网页图片分类、对外提示与敏感信息隔离。
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { transformSync } = require('esbuild');

function load(name) {
  const source = readFileSync(join(__dirname, '../src', name + '.ts'), 'utf8');
  const { code } = transformSync(source, { loader: 'ts', format: 'cjs', target: 'es2022' });
  return new Function('module', 'exports', 'require', 'process', 'fetch', code);
}
const web = { exports: {} };
load('core/web-image')(web, web.exports, require);
const assets = load('app/assets');
const url = 'https://example.org/private-image?token=secret-token';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j7WQAAAAASUVORK5CYII=', 'base64');
const data = 'data:image/png;base64,';
const headers = { 'content-type': 'image/png' };
function fixture(respond, sharp = require('sharp')) {
  const calls = [];
  const mod = { exports: {} };
  const imports = { sharp, '../core/web-image': web.exports, '../core/i18n': { t: key => key } };
  assets(mod, mod.exports, key => imports[key] ?? require(key), { env: {} }, async (target, options) => {
    calls.push({ target: String(target), options });
    return respond();
  });
  const read = mod.exports.readWebImage;
  const reject = (code, source = url, status) => assert.rejects(read(source), error => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, '无法读取网页图片，请下载后拖入或复制图片后粘贴。');
    assert.equal(error.code, 'WEB_IMAGE_' + code);
    assert.equal(error.status, status);
    assert.equal(error.cause, undefined);
    assert.doesNotMatch(error.stack + JSON.stringify(error), /secret-token|private-image|secret-proxy|base64,/);
    return true;
  });
  return { read, reject, calls, api: mod.exports };
}

test('网页图片来源与内联图片错误不联网，正常 PNG 保留原始数据', async () => {
  const { calls, reject, read } = fixture();
  for (const source of [null, 'http://example.org', 'https://127.0.0.1', 'https://user:secret-token@example.org'])
    await reject('SOURCE', source);
  await reject('DATA_URI', data + '!secret-token');
  await reject('DECODE', data + Buffer.from('secret-token').toString('base64'));
  assert.deepEqual(await read(data + png.toString('base64')), { name: 'web-image.png', bytes: png });
  assert.equal(calls.length, 0);
});

test('网页图片重定向逐跳验证，拒绝缺失、无效、受限目标和超限跳转', async () => {
  for (const location of ['', 'https://[', 'https://localhost/private-image']) {
    const { calls, reject } = fixture(() => new Response(null, { status: 302, headers: { location } }));
    await reject('REDIRECT');
    assert.equal(calls.length, 1);
  }
  const redirect = () => new Response('redirect', { status: 302, headers: { location: '/other' } });
  const loop = fixture(redirect);
  await loop.reject('REDIRECT_LIMIT');
  assert.equal(loop.calls.length, 5);
  const replies = [redirect(), new Response(png, { headers })];
  const ok = fixture(() => replies.shift());
  assert.deepEqual(await ok.read(url), { name: 'web-image.png', bytes: png });
  assert.deepEqual(ok.calls.map(item => item.target), [url, 'https://example.org/other']);
  for (const { options } of ok.calls) {
    assert.equal(options.redirect, 'manual');
    assert.equal(options.credentials, 'omit');
    assert.ok(options.signal instanceof AbortSignal);
  }
});

test('网页图片区分网络、超时、HTTP 状态、错误类型、空响应和流中断', async () => {
  await fixture(() => { throw Error('secret-proxy'); }).reject('NETWORK');
  await fixture(() => { throw new DOMException(url, 'TimeoutError'); }).reject('TIMEOUT');
  await fixture(() => new Response(null, { status: 403 })).reject('HTTP', url, 403);
  await fixture(() => new Response('secret-token')).reject('CONTENT_TYPE');
  await fixture(() => new Response(null, { status: 204 })).reject('EMPTY');
  await fixture(() => new Response('', { headers })).reject('EMPTY');
  const broken = new ReadableStream({ start(controller) { controller.error(Error(url)); } });
  await fixture(() => new Response(broken, { headers })).reject('STREAM');
});

test('网页图片分别检查声明长度和流中实际大小，拒绝后释放响应', async () => {
  const limit = 20 * 1024 * 1024;
  let cancelled = false;
  const stream = new ReadableStream({ cancel() { cancelled = true; } });
  await fixture(() => new Response(stream, { headers: { ...headers, 'content-length': String(limit + 1) } }))
    .reject('TOO_LARGE');
  assert.equal(cancelled, true);
  const large = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array(limit + 1)); controller.close(); } });
  await fixture(() => new Response(large, { headers })).reject('TOO_LARGE');
});

test('网页图片区分不支持格式及允许来源 SVG 转换失败，不带出原始异常', async () => {
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2"><rect width="2" height="2"/></svg>';
  const response = () => new Response(svg, { headers: { 'content-type': 'image/svg+xml' } });
  await fixture(response).reject('FORMAT');
  const wikimedia = 'https://upload.wikimedia.org/private-image';
  const result = await fixture(response).read(wikimedia);
  assert.equal(result.name, 'web-image.png');
  assert.deepEqual(result.bytes.subarray(0, 8), png.subarray(0, 8));
  const faulty = () => ({ metadata: async () => ({ format: 'svg' }), resize() { throw Error(url); } });
  await fixture(response, faulty).reject('CONVERT', wikimedia);
});

test('网页图片 IPC 仅传分类、状态和友好提示，预加载保留拒绝语义及成功数组', async () => {
  const channel = 'reading:import-web-image';
  const { calls, api } = fixture(() => new Response('secret-token', { status: 429 }));
  const sender = {};
  const handlers = new Map();
  const saved = [{ id: 'synthetic-asset', mime: 'image/png' }];
  const main = { exports: {} };
  let imports = 0;
  const modules = {
    electron: { ipcMain: { handle: (name, fn) => handlers.set(name, fn) } },
    './table-file': { registerTableExport() {} },
    './training-tasks': { trainingTasks: () => ({ cancel() {} }) },
    './study-file-export': { exportStudyFiles() {} },
    './file-snapshot-restore': { restoreCardSnapshot() {} },
    '../core/action-contracts': { workerErrorCounts: () => ({}) },
    '../core/setting-access': { isWindowSetting: () => false },
    './import-parameters': { selectAnkiImport() {} },
    '../core/i18n': { t: key => key },
    './assets': {
      ...api,
      async importAttachments(_dir, images) {
        imports++;
        assert.deepEqual(images, [{ name: 'web-image.png', bytes: png }]);
        return saved;
      },
    },
  };
  load('app/main-requests')(main, main.exports, key => modules[key] ?? {});
  main.exports.registerMainRequests({
    windows: { isOurWindow: candidate => candidate === sender },
    paths: { dataDir: () => 'synthetic' },
    worker: { waitForDatabase: async () => {} },
  });
  const handle = handlers.get(channel);
  await assert.rejects(handle({ sender: {} }, url), /无效附件/);
  assert.equal(calls.length, 0);
  let bridge, packet;
  const electron = {
    contextBridge: { exposeInMainWorld(name, value) { if (name === 'reading') bridge = value; } },
    ipcRenderer: {
      async invoke(name, source) {
        assert.equal(name, channel);
        packet = structuredClone(await handle({ sender }, source));
        return packet;
      },
    },
  };
  const preload = { exports: {} };
  load('app/preload')(preload, preload.exports, key => key === 'electron' ? electron : { installGradeStyle() {} }, { platform: process.platform });
  const message = '无法读取网页图片，请下载后拖入或复制图片后粘贴。';
  for (const [source, code, status] of [['https://localhost', 'WEB_IMAGE_SOURCE', undefined], [url, 'WEB_IMAGE_HTTP', 429]]) {
    await assert.rejects(bridge.importWebImage(source), error => {
      assert.deepEqual(packet, { code, status, message });
      assert.equal(error.code, code);
      assert.equal(error.status, status);
      assert.equal(error.message, message);
      assert.equal(String(error), message);
      return true;
    });
  }
  assert.equal(imports, 0);
  assert.deepEqual(await bridge.importWebImage(data + png.toString('base64')), saved);
  assert.equal(imports, 1);
});
