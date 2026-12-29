const assert = require('node:assert/strict');
const { test } = require('node:test');
const { join, resolve } = require('node:path');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  stdin: {
    contents: `export {pullContentVersions} from './sync/auth-transport/content-transport';`,
    resolveDir: join(__dirname, '../src'),
    loader: 'ts',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
  loader: { '.md': 'text' },
});
const mod = { exports: {} };
new Function('module', 'require', '__dirname', bundle.outputFiles[0].text)(
  mod,
  require,
  resolve(__dirname, '../src'),
);
const { pullContentVersions } = mod.exports;

const id = n => String(n).padStart(64, '0');
const version = n => ({ id: id(n), nodeId: 'node-' + n, parents: [], value: null });
const applyReport = () => ({
  applied: 0,
  merged: 0,
  conflicts: 0,
  pending: 0,
  missingAssets: [],
  waiting: [],
});

// 假对端：pages 为 /sync/content/ids 分页，missing 为本机缺失集合（可为函数以模拟去重），
// store 为对端实际可提供的版本对象表。
function harness({ pages, missing, store, apply }) {
  const seen = { list: [], missing: [], read: [], receive: [], apply: 0 };
  let pageIndex = 0;
  const post = async (path, payload) => {
    if (path === '/sync/content/ids') {
      seen.list.push(payload);
      assert.ok(pageIndex < pages.length, '不应请求多余分页');
      return pages[pageIndex++];
    }
    assert.equal(path, '/sync/content/read', '只应请求内容版本读取路径');
    seen.read.push(payload.ids.slice());
    return { versions: payload.ids.map(versionId => store.get(versionId)) };
  };
  const call = async (action, payload = {}) => {
    if (action === 'syncContentMissing') {
      seen.missing.push(payload.ids.slice());
      return typeof missing === 'function' ? missing(payload.ids) : missing;
    }
    if (action === 'syncContentReceive') {
      seen.receive.push(payload.versions.map(item => item.id));
      return true;
    }
    if (action === 'syncContentApply') {
      seen.apply++;
      return apply ?? applyReport();
    }
    throw Error('未预期的 action: ' + action);
  };
  return { pull: () => pullContentVersions(post, call), seen };
}

test('receivedIds 只含本轮实际读取的版本 id，已存在的 listed id 不进入结果', async () => {
  const all = [1, 2, 3, 4].map(id);
  const fetched = [2, 4].map(id);
  const { pull, seen } = harness({
    pages: [{ ids: all, nextAfter: null }],
    missing: fetched,
    store: new Map([2, 4].map(n => [id(n), version(n)])),
  });
  const result = await pull();
  assert.deepEqual(seen.missing, [all]);
  assert.deepEqual(seen.read, [fetched]);
  assert.deepEqual(seen.receive, [fetched]);
  assert.equal(result.received, 2, '原 received 计数保持');
  assert.deepEqual(result.receivedIds, fetched);
  assert.equal(seen.apply, 1);
});

test('去重：缺失集合去重后不重复计入，也不返回不存在的 id', async () => {
  const listed = [1, 2, 3].map(id);
  const missing = [2, 3].map(id);
  const { pull, seen } = harness({
    pages: [{ ids: listed, nextAfter: null }],
    missing: requested => [...new Set(requested)].filter(versionId => missing.includes(versionId)),
    store: new Map([2, 3].map(n => [id(n), version(n)])),
  });
  const result = await pull();
  assert.deepEqual(seen.read, [missing]);
  assert.equal(result.received, missing.length);
  assert.deepEqual(result.receivedIds, missing);
  assert.ok(result.receivedIds.every(versionId => seen.read[0].includes(versionId)));
  assert.ok(!result.receivedIds.includes(id(1)));
});

test('缺项：对端未提供所请求的缺失版本时报错，不产生不存在 id 的回执', async () => {
  const { pull, seen } = harness({
    pages: [{ ids: [1, 2, 3, 4].map(id), nextAfter: null }],
    missing: [2, 4].map(id),
    store: new Map([[id(2), version(2)]]),
  });
  await assert.rejects(pull(), /对端未返回所请求的卡片版本/);
  assert.deepEqual(seen.receive, []);
  assert.equal(seen.apply, 0);
});

test('按水位分页：receivedIds 跨页按读取顺序累积，缺项不出现在结果中', async () => {
  const pages = [
    { entries: [{ id: id(1), seq: 10 }, { id: id(2), seq: 20 }], more: true, lastSeq: 20 },
    { entries: [{ id: id(3), seq: 30 }, { id: id(4), seq: 40 }], more: false, lastSeq: 40 },
  ];
  const store = new Map([1, 2, 4].map(n => [id(n), version(n)]));
  const seen = { read: [], receive: [] };
  const post = async (path, payload) => {
    if (path === '/sync/content/ids' && payload.since === Number.MAX_SAFE_INTEGER)
      return { indexId: 'idx-a' };
    if (path === '/sync/content/ids') return { ...pages.shift(), indexId: 'idx-a' };
    assert.equal(path, '/sync/content/read');
    seen.read.push(payload.ids.slice());
    return { versions: payload.ids.map(versionId => store.get(versionId)) };
  };
  const call = async (action, payload = {}) => {
    if (action === 'syncContentPeerSeq') return 0;
    if (action === 'syncContentMissing')
      return payload.ids.filter(versionId => store.has(versionId));
    if (action === 'syncContentReceive') {
      seen.receive.push(payload.versions.map(item => item.id));
      return true;
    }
    if (action === 'syncContentPeerSeqSave') return true;
    if (action === 'syncContentApply') return applyReport();
    throw Error('未预期的 action: ' + action);
  };
  const result = await pullContentVersions(post, call, false, 'seq-device');
  assert.equal(seen.read.length, 2);
  assert.deepEqual(result.receivedIds, [id(1), id(2), id(4)]);
  assert.equal(result.received, 3);
  assert.deepEqual(seen.receive, [[id(1), id(2)], [id(4)]]);
});

test('本轮缺失集合为空时 receivedIds 为空，received 计数为 0', async () => {
  const { pull, seen } = harness({
    pages: [{ ids: [1, 2].map(id), nextAfter: null }],
    missing: [],
    store: new Map(),
  });
  const result = await pull();
  assert.equal(result.received, 0);
  assert.deepEqual(result.receivedIds, []);
  assert.deepEqual(seen.read, []);
  assert.equal(seen.apply, 1);
});

test('成功路径返回 peerIndexId/peerIds/appliedIds：peerIds 含无需拉取的 id 且去重保序', async () => {
  const all = [1, 2, 3, 4].map(id);
  const fetched = [2, 4].map(id);
  const { pull } = harness({
    pages: [{ ids: all, nextAfter: null }],
    missing: fetched,
    store: new Map([2, 4].map(n => [id(n), version(n)])),
  });
  const result = await pull();
  assert.equal(result.peerIndexId, '', '未使用 seq 时 peerIndexId 为空');
  assert.deepEqual(result.peerIds, all, 'peerIds 保留对端分页顺序且含无需拉取的 id');
  assert.deepEqual(result.appliedIds, fetched, '无冲突无待处理时 appliedIds 等于本轮 receivedIds');
  assert.deepEqual(result.receivedIds, fetched);
});

test('按水位分页时 peerIndexId 为本次使用的 indexId，peerIds 跨页去重保序', async () => {
  const pages = [
    { entries: [{ id: id(1), seq: 10 }, { id: id(2), seq: 20 }], more: true, lastSeq: 20 },
    { entries: [{ id: id(2), seq: 25 }, { id: id(3), seq: 30 }, { id: id(4), seq: 40 }], more: false, lastSeq: 40 },
  ];
  const store = new Map([1, 2, 4].map(n => [id(n), version(n)]));
  const have = new Set();
  const post = async (path, payload) => {
    if (path === '/sync/content/ids' && payload.since === Number.MAX_SAFE_INTEGER)
      return { indexId: 'idx-b' };
    if (path === '/sync/content/ids') return { ...pages.shift(), indexId: 'idx-b' };
    assert.equal(path, '/sync/content/read');
    return { versions: payload.ids.map(versionId => store.get(versionId)) };
  };
  const call = async (action, payload = {}) => {
    if (action === 'syncContentPeerSeq') return 0;
    if (action === 'syncContentMissing')
      return payload.ids.filter(versionId => store.has(versionId) && !have.has(versionId));
    if (action === 'syncContentReceive') {
      for (const item of payload.versions) have.add(item.id);
      return true;
    }
    if (action === 'syncContentPeerSeqSave') return true;
    if (action === 'syncContentApply') return applyReport();
    throw Error('未预期的 action: ' + action);
  };
  const result = await pullContentVersions(post, call, false, 'seq-device');
  assert.equal(result.peerIndexId, 'idx-b');
  assert.deepEqual(result.peerIds, [id(1), id(2), id(3), id(4)], '重复 id 只保留首次出现顺序');
  assert.deepEqual(result.appliedIds, [id(1), id(2), id(4)]);
});

test('有冲突时不报已应用：appliedIds 为空，receivedIds/peerIds 仍保留', async () => {
  const all = [1, 2, 3].map(id);
  const { pull } = harness({
    pages: [{ ids: all, nextAfter: null }],
    missing: [2].map(id),
    store: new Map([[id(2), version(2)]]),
    apply: { ...applyReport(), applied: 1, conflicts: 1 },
  });
  const result = await pull();
  assert.deepEqual(result.receivedIds, [id(2)]);
  assert.deepEqual(result.peerIds, all);
  assert.deepEqual(result.appliedIds, [], '冲突时不能把已读取当成已应用');
});

test('有 pending 时不报已应用：appliedIds 为空', async () => {
  const all = [1, 2, 3].map(id);
  const { pull } = harness({
    pages: [{ ids: all, nextAfter: null }],
    missing: [1, 3].map(id),
    store: new Map([1, 3].map(n => [id(n), version(n)])),
    apply: { ...applyReport(), merged: 1, pending: 2 },
  });
  const result = await pull();
  assert.deepEqual(result.receivedIds, [id(1), id(3)]);
  assert.deepEqual(result.peerIds, all);
  assert.deepEqual(result.appliedIds, [], '待处理时不能把已读取当成已应用');
});
