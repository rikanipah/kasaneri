// 只在 os.tmpdir() 临时目录读写 gap-index.json，直接 require 已构建的原生 Rust 核心，不触碰正式数据。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  stdin: {
    contents: `export {GapProtocolStore, recordContentGapReceipt} from './sync/runtime/gap-protocol';`,
    resolveDir: join(__dirname, '../src'),
    loader: 'ts',
  },
  platform: 'node',
  format: 'cjs',
  bundle: true,
  write: false,
});

const nativeName = `kasaneri-core.${process.platform}-${process.arch}.node`;
const native = require(join(__dirname, '..', 'native', nativeName));
const nativeRequire = id => (id.endsWith(nativeName) ? native : require(id));
const loadModule = () => {
  const mod = { exports: {} };
  new Function('module', 'require', '__dirname', bundle.outputFiles[0].text)(
    mod,
    nativeRequire,
    resolve(__dirname, '../src'),
  );
  return mod.exports;
};
const loadStore = stateDir => new (loadModule().GapProtocolStore)(stateDir);

const receipt = (deviceId, indexId, overrides = {}) => ({
  deviceId,
  indexId,
  confirmed: [],
  pendingSend: [],
  pendingReceive: [],
  pendingApply: [],
  at: 100,
  ...overrides,
});

const tempDir = () => mkdtempSync(join(tmpdir(), 'kasaneri-gap-protocol-'));
const cleanup = dir => rmSync(dir, { recursive: true, force: true, maxRetries: 3 });

test('同代回执 confirmed 并集与 pending 刷新', () => {
  const dir = tempDir();
  try {
    const store = loadStore(dir);
    store.recordReceipt('shared-1', receipt('PC', 'gen-1', {
      confirmed: ['x1', 'x2'],
      pendingApply: ['p1'],
      at: 100,
    }));
    const merged = store.recordReceipt('shared-1', receipt('PC', 'gen-1', {
      confirmed: ['x2', 'x3'],
      pendingSend: ['s1'],
      pendingApply: ['p1', 'p2'],
      at: 120,
    }));
    assert.deepEqual(merged.confirmed, ['x1', 'x2', 'x3']);
    assert.deepEqual(merged.pendingSend, ['s1']);
    assert.deepEqual(merged.pendingApply, ['p1', 'p2']);
    assert.equal(merged.at, 120);
  } finally {
    cleanup(dir);
  }
});

test('同代去重并集：电脑 8 项、平板 7 项、交集 3 项，总数 12 且同项只计一次', () => {
  const dir = tempDir();
  try {
    const store = loadStore(dir);
    // 按 §9.3：本机持有 12 项全集；电脑缺 a1-a8（8 项），平板缺 a1-a3+b1-b4（7 项），交集 3 项。
    const all = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'b1', 'b2', 'b3', 'b4'];
    const pcMissing = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8'];
    const tabletMissing = ['a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'b4'];
    // 两端各自上报缺项，confirmed 记录本端已具备的其余对象。
    store.recordReceipt('shared-1', receipt('PC', 'gen-1', {
      confirmed: all.filter(id => !pcMissing.includes(id)),
      pendingReceive: pcMissing,
    }));
    store.recordReceipt('shared-1', receipt('TABLET', 'gen-1', {
      confirmed: all.filter(id => !tabletMissing.includes(id)),
      pendingReceive: tabletMissing,
    }));
    const sum = store.summary('shared-1', { indexId: 'gen-1', confirmed: all });
    assert.equal(sum.devices.find(d => d.deviceId === 'PC').pendingSend, 8);
    assert.equal(sum.devices.find(d => d.deviceId === 'TABLET').pendingSend, 7);
    assert.equal(sum.totals.pendingSend, 12, '8 + 7 - 3 = 12，同项跨设备只计一次');
    assert.equal(sum.totals.unfinishedDevices, 2);
    assert.equal(sum.totals.totalUnion, 12);
    const rust = native.syncGapCountsJson(JSON.stringify([
      { deviceId: 'PC', items: pcMissing },
      { deviceId: 'TABLET', items: tabletMissing },
    ]));
    assert.equal(JSON.parse(rust).totalUnion, sum.totals.pendingSend);
  } finally {
    cleanup(dir);
  }
});

test('同代 gapDiff 驱动待发送/待接收与逐类、总并集去重', () => {
  const dir = tempDir();
  try {
    const store = loadStore(dir);
    const local = { indexId: 'gen-1', confirmed: ['c', 'a', 'b'] };
    store.recordReceipt('shared-1', receipt('B', 'gen-1', {
      confirmed: ['d', 'b', 'e', 'd', 'c'],
      pendingSend: ['d', 'e', 'e'],
      pendingApply: ['p1', 'p2'],
    }));
    store.recordReceipt('shared-1', receipt('C', 'gen-1', {
      confirmed: ['d', 'b', 'e'],
      pendingApply: ['p2', 'p3'],
    }));
    const sum = store.summary('shared-1', local);
    const b = sum.devices.find(d => d.deviceId === 'B');
    assert.deepEqual(b.pendingSendIds, ['a']);
    assert.deepEqual(b.pendingReceiveIds, ['d', 'e']);
    assert.deepEqual(b.pendingApplyIds, ['p1', 'p2']);
    assert.equal(b.pendingSend, 1);
    assert.equal(b.pendingReceive, 2);
    assert.equal(b.pendingApply, 2);
    assert.equal(sum.totals.pendingSend, 2, 'B、C 都缺 a，去重仍为 1；C 另缺 c');
    assert.equal(sum.totals.pendingReceive, 2);
    assert.equal(sum.totals.pendingApply, 3, 'p2 跨设备只计一次');
    assert.equal(sum.totals.totalUnion, 7, 'a/c/d/e/p1/p2/p3 按最终有效对象去重');
    const rust = JSON.parse(native.syncGapDiffJson(
      'gen-1',
      'gen-1',
      JSON.stringify(local.confirmed),
      JSON.stringify(['d', 'b', 'e', 'd', 'c']),
    ));
    assert.equal(rust.comparable, true);
    assert.deepEqual(rust.missingLocally, b.pendingReceiveIds);
    assert.deepEqual(rust.missingRemotely, b.pendingSendIds);
  } finally {
    cleanup(dir);
  }
});

test('换代清旧进度且不沿用旧进度，跨代 unknown 不当零', () => {
  const dir = tempDir();
  try {
    const store = loadStore(dir);
    store.recordReceipt('shared-1', receipt('B', 'gen-1', {
      confirmed: ['a1', 'a2', 'a3'],
      pendingSend: ['old-send'],
      pendingReceive: ['old-recv'],
      pendingApply: ['old-apply'],
      at: 10,
    }));
    store.recordReceipt('shared-1', receipt('C', 'gen-1', {
      confirmed: ['a1', 'a2', 'a3'],
      pendingApply: ['c-apply'],
      at: 10,
    }));
    const before = store.summary('shared-1', { indexId: 'gen-1', confirmed: ['a1', 'a2', 'a3', 'old-send'] });
    assert.equal(before.totals.complete, true);
    assert.equal(before.totals.pendingApply, 2);

    // 换代回执必须清空旧代 confirmed 与 pending，只保留新代证据
    const upgraded = store.recordReceipt('shared-1', receipt('B', 'gen-2', {
      confirmed: ['b1', 'b2'],
      pendingApply: ['new-apply'],
      at: 20,
    }));
    assert.equal(upgraded.indexId, 'gen-2');
    assert.deepEqual(upgraded.confirmed, ['b1', 'b2']);
    assert.deepEqual(upgraded.pendingSend, []);
    assert.deepEqual(upgraded.pendingReceive, []);
    assert.deepEqual(upgraded.pendingApply, ['new-apply']);

    const after = store.summary('shared-1', { indexId: 'gen-1', confirmed: ['a1', 'a2', 'a3'] });
    const b = after.devices.find(d => d.deviceId === 'B');
    assert.equal(b.comparable, false);
    assert.equal(b.unknown, true);
    assert.equal(b.pendingSend, null);
    assert.equal(b.pendingReceive, null);
    assert.equal(b.pendingApply, null);
    assert.deepEqual(b.pendingSendIds, []);
    assert.equal(after.totals.unknownDevices, 1);
    assert.equal(after.totals.complete, false);
    assert.equal(after.totals.pendingApply, 1, '仅统计同代 C 的待应用，B 的未知不沿用旧进度也不当零');
    assert.equal(JSON.parse(native.syncGapDiffJson('gen-1', 'gen-2', JSON.stringify(['a1']), JSON.stringify(['b1'])))
      .comparable, false);
  } finally {
    cleanup(dir);
  }
});

test('持久化重开：confirmed 并集、pending 与换代状态均保留，跨库隔离', () => {
  const dir = tempDir();
  try {
    const first = loadStore(dir);
    first.recordReceipt('shared-A', receipt('B', 'gen-1', { confirmed: ['u1', 'u2'], pendingReceive: ['w1'], pendingApply: ['q1'] }));
    first.recordReceipt('shared-A', receipt('B', 'gen-1', { confirmed: ['u2', 'u3'], pendingReceive: ['w2'], pendingApply: ['q2'], at: 150 }));
    first.recordReceipt('shared-B', receipt('B', 'gen-1', { confirmed: ['other'], pendingSend: ['only-b'] }));
    const reopened = loadStore(dir);
    const sumA = reopened.summary('shared-A', { indexId: 'gen-1', confirmed: ['u1', 'u2', 'u3', 'w2'] });
    const sumB = reopened.summary('shared-B', { indexId: 'gen-1', confirmed: ['other'] });
    assert.equal(sumA.devices.length, 1);
    assert.deepEqual(sumA.devices[0].pendingApplyIds, ['q2']);
    assert.equal(sumA.devices[0].pendingSend, 1, 'pending 三组以最新回执为准，旧 w1 不沿用');
    assert.deepEqual(sumA.devices[0].pendingSendIds, ['w2']);
    const saved = JSON.parse(readFileSync(join(dir, 'gap-index.json'), 'utf8')).libraries
      .find(lib => lib.sharedId === 'shared-A').devices.find(d => d.deviceId === 'B');
    assert.deepEqual(saved.confirmed, ['u1', 'u2', 'u3']);
    assert.equal(sumB.totals.pendingSend, 0);
    assert.equal(sumA.totals.pendingApply, 1);
    assert.equal(sumA.devices[0].at, 150);
    assert.equal(JSON.stringify(reopened.summary('shared-C')), JSON.stringify({
      sharedId: 'shared-C',
      localIndexId: '',
      devices: [],
      totals: {
        pendingSend: 0,
        pendingReceive: 0,
        pendingApply: 0,
        totalUnion: 0,
        unfinishedDevices: 0,
        unknownDevices: 0,
        complete: true,
      },
    }));
  } finally {
    cleanup(dir);
  }
});

test('本机有效索引与新改动进入 confirmed 与 pendingSend，本机最新与待发并存', () => {
  const dir = tempDir();
  try {
    const { GapProtocolStore, recordContentGapReceipt } = loadModule();
    const store = new GapProtocolStore(dir, 'LOCAL');
    const sum = recordContentGapReceipt(store, 'shared-1', 'LOCAL', 'PEER', {
      peerIndexId: 'gen-1',
      peerIds: ['a', 'b'],
      receivedIds: [],
      appliedIds: ['a', 'b'],
      localIds: ['a', 'b', 'new-1', 'new-2'],
    });
    assert.equal(sum.localIndexId, 'gen-1');
    assert.equal(sum.totals.complete, true);
    assert.equal(sum.totals.pendingSend, 2, '本机新改动进入待发送');
    const peer = sum.devices.find(d => d.deviceId === 'PEER');
    assert.deepEqual(peer.pendingSendIds, ['new-1', 'new-2']);
    assert.equal(peer.pendingSend, 2);
    const local = sum.devices.find(d => d.deviceId === 'LOCAL');
    assert.equal(local.pendingSend, 0, '本机行自身无待发差额');
    assert.deepEqual(local.pendingReceiveIds, []);
    const saved = JSON.parse(readFileSync(join(dir, 'gap-index.json'), 'utf8')).libraries
      .find(lib => lib.sharedId === 'shared-1').devices.find(d => d.deviceId === 'LOCAL');
    assert.deepEqual(saved.confirmed, ['a', 'b', 'new-1', 'new-2']);
    assert.deepEqual(saved.pendingSend, ['new-1', 'new-2']);

    // 未提供本机索引时保持旧行为：只记已应用对象，不伪造待发送。
    const fallback = recordContentGapReceipt(store, 'shared-2', 'LOCAL', 'PEER', {
      peerIndexId: 'gen-1',
      peerIds: ['x'],
      receivedIds: [],
      appliedIds: ['x'],
    });
    assert.equal(fallback.totals.pendingSend, 0);
    const savedFallback = JSON.parse(readFileSync(join(dir, 'gap-index.json'), 'utf8')).libraries
      .find(lib => lib.sharedId === 'shared-2').devices.find(d => d.deviceId === 'LOCAL');
    assert.deepEqual(savedFallback.confirmed, ['x']);
    assert.deepEqual(savedFallback.pendingSend, []);
  } finally {
    cleanup(dir);
  }
});

test('损坏文件降级为空：损坏后 summary 全为空，可重新写入并恢复', () => {
  for (const corrupt of ['{not json', '{"schemaVersion":1,"libraries":[]}', '{"schemaVersion":2,"libraries":{}}']) {
    const dir = tempDir();
    try {
      const file = join(dir, 'gap-index.json');
      writeFileSync(file, corrupt, 'utf8');
      const store = loadStore(dir);
      const empty = store.summary('shared-X', { indexId: 'gen-1', confirmed: ['a'] });
      assert.deepEqual(empty.devices, []);
      assert.equal(empty.totals.totalUnion, 0);
      store.recordReceipt('shared-X', receipt('B', 'gen-1', { confirmed: ['a', 'b'] }));
      const recovered = loadStore(dir).summary('shared-X', { indexId: 'gen-1', confirmed: ['a', 'b', 'c'] });
      assert.equal(recovered.totals.pendingSend, 1);
      assert.deepEqual(recovered.devices[0].pendingSendIds, ['c']);
    } finally {
      cleanup(dir);
    }
  }
});
