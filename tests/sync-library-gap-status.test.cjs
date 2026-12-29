/** 验证资料库「最新」只认本机完整证据：未知计数显示待核对，已知零待发可 ok，冲突优先 warning。 */
const assert = require('node:assert/strict');
const {test} = require('node:test');
const path = require('node:path');
const {buildSync} = require('esbuild');

const source = buildSync({
  stdin: {
    resolveDir: path.resolve(__dirname, '..'),
    contents: "export * from './src/ui/preferences/sync-overview/model';",
    loader: 'ts',
  },
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  external: ['electron'],
}).outputFiles[0].text;
const mod = {exports: {}};
new Function('module', 'exports', 'require', source)(mod, mod.exports, require);
const model = mod.exports;

const now = 100000;
const entry = {id: 'one', name: 'First', sharedId: 'abc', createdAt: '2025-02-01'};
const zeroCounts = {structure: 0, entries: 0, waiting: 0, listedStructure: 0};
const snapshot = (status = {}, extra = {}) => ({
  config: {enabled: true, peers: [{name: 'peer', address: 'local'}]},
  status: {lastOk: now - 1000, lastCheck: now - 1000, okPeers: 1, error: '', logs: [], ...status},
  ...extra,
});
const view = (status, active = true) =>
  model.libraryRows(snapshot(status), [], now)(entry, active);

test('当前库 pendingCountsKnown 为 false 或缺失时，新鲜 lastOk 与连接正常不得显示 ok', () => {
  const fresh = {lastOk: now - 1000, lastCheck: now - 1000, okPeers: 1, pendingCounts: zeroCounts};
  for (const status of [
    {...fresh, pendingCountsKnown: false},
    {...fresh},
    {...fresh, pendingCountsKnown: false, dirtyContent: 0, stagedOps: 0, contentPending: 0},
  ]) {
    const badge = view(status).badge;
    assert.notEqual(badge.state, 'ok');
    assert.equal(badge.title, '待核对');
  }
});

test('当前库 pendingCounts 未知或字段不完整时不得当作零而显示 ok', () => {
  const known = {lastOk: now - 1000, lastCheck: now - 1000, okPeers: 1, pendingCountsKnown: true};
  for (const status of [
    known,
    {...known, pendingCounts: {structure: 0, entries: 0, waiting: 0}},
    {...known, pendingCounts: {...zeroCounts, waiting: NaN}},
    {...known, pendingCounts: {...zeroCounts, entries: -1}},
  ]) {
    const badge = view(status).badge;
    assert.notEqual(badge.state, 'ok');
    assert.equal(badge.title, '待核对');
  }
});

test('本机计数已核实且零待发时显示已同步', () => {
  const badge = view({
    lastOk: now - 1000,
    lastCheck: now - 1000,
    okPeers: 1,
    pendingCountsKnown: true,
    pendingCounts: zeroCounts,
    dirtyContent: 0,
    stagedOps: 0,
    contentPending: 0,
  }).badge;
  assert.equal(badge.state, 'ok');
  assert.equal(badge.title, '已同步');
});

test('已知待发正数仍有明确状态，不伪装成待核对或未知', () => {
  const dirty = view({
    lastOk: now - 1000,
    lastCheck: now - 1000,
    okPeers: 1,
    pendingCountsKnown: true,
    pendingCounts: zeroCounts,
    dirtyContent: 3,
    stagedOps: 0,
    contentPending: 0,
  }).badge;
  assert.equal(dirty.state, 'warning');
  assert.notEqual(dirty.title, '待核对');
  assert.match(dirty.title, /3/);

  const staged = view({
    lastOk: now - 1000,
    lastCheck: now - 1000,
    okPeers: 1,
    pendingCountsKnown: true,
    pendingCounts: zeroCounts,
    dirtyContent: 0,
    stagedOps: 2,
    contentPending: 0,
  }).badge;
  assert.equal(staged.state, 'warning');
  assert.notEqual(staged.title, '待核对');
  assert.match(staged.title, /2/);
});

test('有冲突时优先 warning，即使本机计数未知也不显示待核对', () => {
  for (const status of [
    {conflicts: 2, pendingCountsKnown: false, pendingCounts: zeroCounts},
    {contentConflicts: 1, pendingCountsKnown: false, pendingCounts: zeroCounts},
    {conflicts: 2, pendingCountsKnown: false, okPeers: 0, lastCheck: 0},
  ]) {
    const badge = view(status).badge;
    assert.equal(badge.state, 'warning');
    assert.match(badge.title, /冲突/);
    assert.notEqual(badge.title, '待核对');
  }
});

test('非当前库后台记录也不因新鲜 lastOk 判最新，本机计数未知显示待核对', () => {
  const row = (extra = {}) => ({
    libraryId: 'one',
    sharedId: 'abc',
    phase: 'complete',
    lastOk: now - 1000,
    ...extra,
  });
  const unknown = model.libraryRows(snapshot({}, {libraries: [row()]}), [], now)(entry, false).badge;
  assert.notEqual(unknown.state, 'ok');
  assert.equal(unknown.title, '待核对');
  const knownZero = model.libraryRows(snapshot({}, {libraries: [row({pendingCount: 0})]}), [], now)(entry, false).badge;
  assert.equal(knownZero.state, 'ok');
  assert.equal(knownZero.title, '已同步');
});
