/** 验证资料库明细消费 gapSummary：逐设备待发送/待接收/待应用、未知不折零、并集总数与未知设备数、旧数据回退探测。 */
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

const now = 1_000_000;
const device = (deviceId, overrides = {}) => ({
  deviceId,
  indexId: 'idx-1',
  comparable: true,
  pendingSend: 0,
  pendingReceive: 0,
  pendingApply: 0,
  unknown: false,
  pendingSendIds: [],
  pendingReceiveIds: [],
  pendingApplyIds: [],
  at: now - 1000,
  ...overrides,
});
const summary = (devices, totals = {}) => ({
  sharedId: 'lib-1',
  localIndexId: 'idx-1',
  devices,
  totals: {
    pendingSend: 0,
    pendingReceive: 0,
    pendingApply: 0,
    totalUnion: 0,
    unfinishedDevices: 0,
    unknownDevices: 0,
    complete: true,
    ...totals,
  },
});
const snapshot = status => ({
  config: {enabled: true, peers: [{name: 'peer', address: 'local'}]},
  status: {lastOk: now - 1000, lastCheck: now - 1000, okPeers: 1, error: '', logs: [], ...status},
});
const byLabel = rows => Object.fromEntries(rows.map(row => [row.label, row.value]));

test('完整差距摘要：本机最新与待发送并存，逐设备展示待发送/待接收/待应用及并集总数', () => {
  const rows = model.libraryGapRows(
    snapshot({
      gapSummary: summary(
        [
          device('pc', {pendingSend: 8, pendingReceive: 7, pendingApply: 0}),
          device('tablet', {pendingSend: 4, pendingReceive: 0, pendingApply: 2}),
        ],
        {pendingSend: 12, pendingReceive: 7, pendingApply: 2, totalUnion: 12, unfinishedDevices: 2},
      ),
    }),
    'lib-1',
    [
      {deviceId: 'pc', name: '电脑', probes: []},
      {deviceId: 'tablet', name: '平板', probes: []},
    ],
    now,
  );
  const map = byLabel(rows);
  assert.equal(map['本机'], '待同步');
  assert.equal(map['待发送'], '12');
  assert.equal(map['待接收'], '7');
  assert.equal(map['待应用'], '2');
  assert.equal(map['并集总数'], '12');
  assert.equal(map['未知设备'], '0 台');
  assert.equal(map['未同步完成设备'], '2 台');
  assert.equal(map['电脑 · 待发送 / 待接收 / 待应用'], '8 / 7 / 0');
  assert.equal(map['平板 · 待发送 / 待接收 / 待应用'], '4 / 0 / 2');
  assert.equal(rows.length, 9);
});

test('本机最新与待发送并存；待接收/待应用>0 显示待同步；冲突或错误时不显示最新', () => {
  const sendOnly = model.libraryGapRows(
    snapshot({
      gapSummary: summary(
        [device('pc', {pendingSend: 12, pendingReceive: 0, pendingApply: 0})],
        {pendingSend: 12, totalUnion: 12, unfinishedDevices: 1},
      ),
    }),
    'lib-1',
    [{deviceId: 'pc', name: '电脑', probes: []}],
    now,
  );
  assert.equal(byLabel(sendOnly)['本机'], '最新');
  assert.equal(byLabel(sendOnly)['待发送'], '12');

  for (const totals of [{pendingReceive: 3}, {pendingApply: 1}]) {
    const rows = model.gapSummaryRows(summary([device('pc', totals)], totals), () => '电脑');
    assert.equal(byLabel(rows)['本机'], '待同步');
  }
  const conflict = model.gapSummaryRows(summary([], {}), id => id, {conflicts: 2});
  assert.notEqual(byLabel(conflict)['本机'], '最新');
  assert.match(byLabel(conflict)['本机'], /2 项冲突/);
  const errored = model.gapSummaryRows(summary([], {}), id => id, {error: '磁盘错误'});
  assert.equal(byLabel(errored)['本机'], '待核对');
});

test('未知设备显示待核对/未知，不折零，并列出未知设备数', () => {
  const rows = model.libraryGapRows(
    snapshot({
      gapSummary: summary(
        [
          device('pc', {pendingSend: 3}),
          device('phone', {
            comparable: false,
            unknown: true,
            pendingSend: null,
            pendingReceive: null,
            pendingApply: null,
          }),
        ],
        {pendingSend: 3, totalUnion: 3, unfinishedDevices: 1, unknownDevices: 1, complete: false},
      ),
    }),
    'lib-1',
    [{deviceId: 'pc', name: '电脑'}, {deviceId: 'phone', name: '手机'}],
    now,
  );
  const map = byLabel(rows);
  assert.equal(map['手机 · 待发送 / 待接收 / 待应用'], '待核对 / 未知');
  assert.notEqual(map['手机 · 待发送 / 待接收 / 待应用'], '0 / 0 / 0');
  assert.equal(map['电脑 · 待发送 / 待接收 / 待应用'], '3 / 0 / 0');
  assert.equal(map['未知设备'], '1 台');
  assert.equal(map['本机'], '最新');

  // 非 comparable 且计数为 null 时同样不得折零；本机无索引时显示待核对。
  const nullCounts = model.gapSummaryRows(
    summary([device('phone', {comparable: true, unknown: false, pendingSend: null})], {unknownDevices: 1, complete: false}),
    () => '手机',
  );
  assert.equal(byLabel(nullCounts)['手机 · 待发送 / 待接收 / 待应用'], '待核对 / 未知');
  const noIndex = model.gapSummaryRows({...summary([]), localIndexId: ''}, id => id);
  assert.equal(byLabel(noIndex)['本机'], '待核对');
});

test('离线设备保留最近一次核对差额并带核对时间，未知仍不折零', () => {
  const at = now - 5000;
  const rows = model.libraryGapRows(
    snapshot({
      gapSummary: summary(
        [
          device('pc', {pendingSend: 12, pendingReceive: 0, pendingApply: 0, at}),
          device('phone', {
            comparable: false,
            unknown: true,
            pendingSend: null,
            pendingReceive: null,
            pendingApply: null,
            at,
          }),
        ],
        {pendingSend: 12, totalUnion: 12, unfinishedDevices: 1, unknownDevices: 1, complete: false},
      ),
    }),
    'lib-1',
    [
      {deviceId: 'pc', name: '电脑', addresses: ['local'], paused: false, verifiedAt: 0, lastAddress: 'local', probes: []},
      {deviceId: 'phone', name: '手机', addresses: ['local'], paused: false, verifiedAt: 0, lastAddress: 'local', probes: []},
    ],
    now,
  );
  const map = byLabel(rows);
  assert.equal(map['电脑 · 待发送 / 待接收 / 待应用'], `12 / 0 / 0 · ${model.timestamp(at)}`);
  assert.equal(map['手机 · 待发送 / 待接收 / 待应用'], '待核对 / 未知');
});

test('旧数据无 gapSummary 时回退在线探测，不误报零', () => {
  const fresh = model.libraryGapRows(
    snapshot({}),
    'lib-1',
    [
      {
        deviceId: 'pc',
        name: '电脑',
        probes: [{address: 'local', ok: true, at: now - 1000, message: 'ok', pendingSend: 12, pendingApply: 3}],
      },
    ],
    now,
  );
  assert.equal(fresh.length, 1);
  assert.match(fresh[0].label, /电脑 · 待发送 \/ 待应用/);
  assert.match(fresh[0].value, /^12 \/ 3 · /);

  const stale = model.libraryGapRows(
    snapshot({}),
    'lib-1',
    [
      {
        deviceId: 'pc',
        name: '电脑',
        probes: [{address: 'local', ok: true, at: now - 700000, message: 'ok', pendingSend: 12, pendingApply: 3}],
      },
    ],
    now,
  );
  assert.equal(stale[0].value, '未知');

  const missing = model.libraryGapRows(snapshot({}), 'lib-1', [{deviceId: 'pc', name: '电脑'}], now);
  assert.equal(missing[0].value, '未知');
  assert.notEqual(missing[0].value, '0 / 0');

  // 其他资料库的 gapSummary 不得串用。
  const other = model.libraryGapRows(
    snapshot({gapSummary: summary([device('pc', {pendingSend: 9})], {pendingSend: 9})}),
    'lib-2',
    [{deviceId: 'pc', name: '电脑', probes: []}],
    now,
  );
  assert.equal(other.length, 1);
  assert.equal(other[0].value, '未知');
});

test('gapSummary 缺失或结构不完整时不输出伪造行', () => {
  assert.deepEqual(model.gapSummaryRows(undefined, id => id), []);
  assert.deepEqual(model.gapSummaryRows(null, id => id), []);
  assert.deepEqual(model.gapSummaryRows({sharedId: 'lib-1', localIndexId: 'idx'}, id => id), []);
});
