'use strict';
// 共享 Rust 核心（kn-ffi-napi）强制同步候选/确认与同步差距计数的纯内存回归。
// 只读取已构建的原生模块，不写库、不联网、不触碰正式环境。
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const nativePath = path.join(__dirname, '..', 'native', `kasaneri-core.${process.platform}-${process.arch}.node`);
const native = require(nativePath);

const hash = (ch) => ch.repeat(64);

const entry = (overrides = {}) => ({
  generation: hash('a'),
  peerDeviceId: 'B',
  deviceName: 'B',
  peerName: 'B',
  online: false,
  digest: hash('d'),
  at: null,
  ...overrides,
});

const callJson = (fn, ...args) => {
  const raw = fn(...args);
  assert.equal(typeof raw, 'string');
  return JSON.parse(raw);
};

test('syncGroupForceCandidatesJson: 不同 generation 全部列出，非法代次忽略', () => {
  const out = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({ generation: hash('a'), peerDeviceId: 'B', peerName: 'B', online: true, at: 10 }),
    entry({ generation: hash('b'), peerDeviceId: 'C', peerName: 'C', online: false, at: 20 }),
    entry({ generation: 'z'.repeat(64), peerDeviceId: 'X', peerName: 'X', online: true, at: 1 }),
    entry({ generation: 'not-a-hash', peerDeviceId: 'Y', peerName: 'Y', online: true, at: 2 }),
    entry({ generation: '', peerDeviceId: 'Z', peerName: 'Z', online: true, at: 3 }),
    entry({ generation: hash('c').toUpperCase(), peerDeviceId: 'W', peerName: 'W', online: true, at: 4 }),
  ]));
  assert.equal(out.conflicts.length, 2);
  assert.deepEqual(out.conflicts.map((c) => c.generation), [hash('a'), hash('b')]);
  // 主冲突取首个在线项
  assert.ok(out.conflict);
  assert.equal(out.conflict.generation, hash('a'));
  assert.equal(out.conflict.online, true);
  // 非法代次不进入任何分组
  for (const c of out.conflicts) {
    assert.ok(!c.sources.some((s) => ['X', 'Y', 'Z', 'W'].includes(s.peerDeviceId)));
  }
});

test('syncGroupForceCandidatesJson: 同代多来源合并，在线覆盖离线 at', () => {
  const out = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({ generation: hash('a'), peerDeviceId: 'D', peerName: 'D', online: false, at: 5 }),
    entry({ generation: hash('a'), peerDeviceId: 'B', peerName: 'B', online: true, at: 10, digest: hash('e') }),
    entry({ generation: hash('a'), peerDeviceId: 'C', peerName: 'C', online: false, at: 7 }),
  ]));
  assert.equal(out.conflicts.length, 1);
  const group = out.conflicts[0];
  assert.equal(group.sources.length, 3);
  assert.equal(group.online, true);
  assert.equal(group.peerDeviceId, 'B');
  assert.equal(group.peerName, 'B');
  assert.equal(group.at, 10);
  assert.equal(group.digest, hash('e'));
  assert.deepEqual(out.conflict, group);
});

test('syncGroupForceCandidatesJson: 全离线时保留首个离线 at，无在线冲突时 conflict 取首组', () => {
  const out = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({ generation: hash('b'), peerDeviceId: 'C', peerName: 'C', online: false, at: 20 }),
    entry({ generation: hash('a'), peerDeviceId: 'D', peerName: 'D', online: false, at: 5 }),
    entry({ generation: hash('a'), peerDeviceId: 'E', peerName: 'E', online: false, at: 9 }),
  ]));
  assert.equal(out.conflicts.length, 2);
  assert.equal(out.conflict.generation, hash('a'));
  assert.equal(out.conflict.online, false);
  assert.equal(out.conflict.at, 5);
  assert.equal(out.conflicts[1].at, 20);
  // 非法 digest 被过滤为 null
  const filtered = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({ generation: hash('a'), digest: 'bad', at: 0 }),
  ]));
  assert.equal(filtered.conflicts[0].digest, null);
  assert.equal(filtered.conflicts[0].at, null);
});

const accepted = [
  { deviceId: 'B', inviteId: 'g1' },
  { deviceId: 'C', inviteId: 'g2' },
];

const confirmation = (overrides = {}) => ({
  peerDeviceId: 'B',
  generation: hash('a'),
  digest: hash('d'),
  localRevision: 'rev1',
  targets: [
    { id: 'C', grant: 'g2' },
    { id: 'B', grant: 'g1' },
  ],
  ...overrides,
});

test('syncValidateForceConfirmationJson: 有效确认返回 valid 及绑定字段', () => {
  const out = callJson(
    native.syncValidateForceConfirmationJson,
    JSON.stringify(confirmation()),
    JSON.stringify(accepted),
  );
  assert.equal(out.valid, true);
  assert.equal(out.reason, 'valid');
  assert.equal(out.generation, hash('a'));
  assert.equal(out.digest, hash('d'));
  assert.equal(out.peerDeviceId, 'B');
});

test('syncValidateForceConfirmationJson: 空 localRevision 返回 stale', () => {
  for (const localRevision of ['', null]) {
    const out = callJson(
      native.syncValidateForceConfirmationJson,
      JSON.stringify(confirmation({ localRevision })),
      JSON.stringify(accepted),
    );
    assert.equal(out.valid, false);
    assert.equal(out.reason, 'stale');
    assert.equal(out.generation, null);
    assert.equal(out.digest, null);
    assert.equal(out.peerDeviceId, null);
  }
  // 非法 generation / digest 同样 stale
  const badGen = callJson(
    native.syncValidateForceConfirmationJson,
    JSON.stringify(confirmation({ generation: 'xyz' })),
    JSON.stringify(accepted),
  );
  assert.equal(badGen.valid, false);
  assert.equal(badGen.reason, 'stale');
});

test('syncValidateForceConfirmationJson: targets 缺项返回 targetsChanged', () => {
  const missing = callJson(
    native.syncValidateForceConfirmationJson,
    JSON.stringify(confirmation({ targets: [{ id: 'B', grant: 'g1' }] })),
    JSON.stringify(accepted),
  );
  assert.equal(missing.valid, false);
  assert.equal(missing.reason, 'targetsChanged');
  assert.equal(missing.generation, null);

  // 授权号不匹配也算 targetsChanged
  const wrongGrant = callJson(
    native.syncValidateForceConfirmationJson,
    JSON.stringify(confirmation({
      targets: [
        { id: 'B', grant: 'g1' },
        { id: 'C', grant: 'gX' },
      ],
    })),
    JSON.stringify(accepted),
  );
  assert.equal(wrongGrant.valid, false);
  assert.equal(wrongGrant.reason, 'targetsChanged');

  // targets 为 null 归为 stale
  const nullTargets = callJson(
    native.syncValidateForceConfirmationJson,
    JSON.stringify(confirmation({ targets: null })),
    JSON.stringify(accepted),
  );
  assert.equal(nullTargets.valid, false);
  assert.equal(nullTargets.reason, 'stale');
});

test('syncGapCountsJson: 8+7 交集 3 并集 12，同项只计一次，unfinishedDevices 2', () => {
  const pcItems = ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a8', 'a1'];
  const tabletItems = ['a1', 'a2', 'a3', 'b1', 'b2', 'b3', 'b4', 'b4'];
  const out = callJson(native.syncGapCountsJson, JSON.stringify([
    { deviceId: 'pc', items: pcItems },
    { deviceId: 'tablet', items: tabletItems },
    { deviceId: 'idle', items: [] },
  ]));
  assert.equal(out.totalUnion, 12);
  assert.equal(out.unfinishedDevices, 2);
  assert.equal(out.deviceCounts.length, 3);
  assert.deepEqual(out.deviceCounts, [
    { deviceId: 'pc', count: 8 },
    { deviceId: 'tablet', count: 7 },
    { deviceId: 'idle', count: 0 },
  ]);
  // 同一设备重复上报合并缺项，不重复计设备
  const merged = callJson(native.syncGapCountsJson, JSON.stringify([
    { deviceId: 'pc', items: ['a1', 'a2'] },
    { deviceId: 'pc', items: ['a2', 'a3'] },
  ]));
  assert.equal(merged.totalUnion, 3);
  assert.equal(merged.unfinishedDevices, 1);
  assert.deepEqual(merged.deviceCounts, [{ deviceId: 'pc', count: 3 }]);
  // 空输入
  const empty = callJson(native.syncGapCountsJson, JSON.stringify([]));
  assert.equal(empty.totalUnion, 0);
  assert.equal(empty.unfinishedDevices, 0);
  assert.deepEqual(empty.deviceCounts, []);
});

test('syncGapDiffJson: 同代去重差异', () => {
  const out = callJson(
    native.syncGapDiffJson,
    'idx-7',
    'idx-7',
    JSON.stringify(['c', 'a', 'b', 'a']),
    JSON.stringify(['d', 'b', 'e', 'd', 'c']),
  );
  assert.equal(out.comparable, true);
  assert.deepEqual(out.missingLocally, ['d', 'e']);
  assert.deepEqual(out.missingRemotely, ['a']);
});

test('syncGapDiffJson: 换代或缺失代次 comparable=false 且空数组', () => {
  const cases = [
    ['idx-6', 'idx-7'],
    ['', 'idx-7'],
    ['idx-7', ''],
    ['', ''],
  ];
  for (const [localIndex, remoteIndex] of cases) {
    const out = callJson(
      native.syncGapDiffJson,
      localIndex,
      remoteIndex,
      JSON.stringify(['a', 'b']),
      JSON.stringify(['b', 'c']),
    );
    assert.equal(out.comparable, false, `${localIndex}/${remoteIndex}`);
    assert.deepEqual(out.missingLocally, []);
    assert.deepEqual(out.missingRemotely, []);
  }
});

// ---- 来源代次关系：localLineage / parents / sources[].relation / commonGenerations ----
const lineage = (generation, parents) => ({ generation, parents });

test('syncGroupForceCandidatesJson: 旧输入缺 localLineage 或 parents 时 relation=unknown 且无共同代次', () => {
  const local = lineage(hash('a'), [hash('b')]);
  const cases = [
    // 旧版输入：完全不带 lineage 字段
    entry({ generation: hash('c'), peerDeviceId: 'B', peerName: 'B' }),
    // 显式 null
    entry({ generation: hash('c'), localLineage: null, parents: null }),
    // 只有本机代次链、缺对端 parents
    entry({ generation: hash('c'), localLineage: local }),
    // 只有对端 parents、缺本机代次链
    entry({ generation: hash('c'), parents: [hash('b')] }),
  ];
  for (const item of cases) {
    const out = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([item]));
    assert.equal(out.conflicts.length, 1);
    const source = out.conflicts[0].sources[0];
    assert.equal(source.relation, 'unknown');
    assert.deepEqual(source.commonGenerations, []);
  }
});

test('syncGroupForceCandidatesJson: 同代 relation=same，共同代次只含当前代次；离线不判断', () => {
  const local = lineage(hash('a'), [hash('b')]);
  const out = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({ generation: hash('a'), localLineage: local, parents: [hash('c')], online: true, peerDeviceId: 'B', peerName: 'B' }),
    entry({ generation: hash('a'), localLineage: local, parents: [hash('b'), hash('c')], online: false, peerDeviceId: 'C', peerName: 'C' }),
  ]));
  assert.equal(out.conflicts.length, 1);
  const sources = out.conflicts[0].sources;
  assert.equal(sources.length, 2);
  // 在线同代：即使父代不同也只返回当前代次
  assert.equal(sources[0].relation, 'same');
  assert.deepEqual(sources[0].commonGenerations, [hash('a')]);
  // 离线来源不做代次推断
  assert.equal(sources[1].relation, 'unknown');
  assert.deepEqual(sources[1].commonGenerations, []);
  // 仅离线同代
  const offline = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({ generation: hash('a'), localLineage: local, parents: [hash('a')], online: false }),
  ]));
  assert.equal(offline.conflicts[0].sources[0].relation, 'unknown');
  assert.deepEqual(offline.conflicts[0].sources[0].commonGenerations, []);
});

test('syncGroupForceCandidatesJson: parents 中的 null 哨兵不算共同代次', () => {
  const local = lineage(hash('a'), [null, hash('b'), null]);
  // 仅共享 null 占位：不算共同
  const onlyNull = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({ generation: hash('c'), localLineage: local, parents: [null], online: true }),
  ]));
  assert.equal(onlyNull.conflicts[0].sources[0].relation, 'unknown');
  assert.deepEqual(onlyNull.conflicts[0].sources[0].commonGenerations, []);

  // 双边全为 null：unknown
  const allNull = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({ generation: hash('c'), localLineage: lineage(hash('a'), [null, null]), parents: [null, null], online: true }),
  ]));
  assert.equal(allNull.conflicts[0].sources[0].relation, 'unknown');
  assert.deepEqual(allNull.conflicts[0].sources[0].commonGenerations, []);

  // 混合：null 被忽略，只返回真实共同代次
  const mixed = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    entry({
      generation: hash('c'),
      localLineage: local,
      parents: [null, hash('b'), null],
      online: true,
    }),
  ]));
  assert.equal(mixed.conflicts[0].sources[0].relation, 'sharedAncestors');
  assert.deepEqual(mixed.conflicts[0].sources[0].commonGenerations, [hash('b')]);
});

test('syncGroupForceCandidatesJson: 跨多代并发分支按来源分别给出 relation 与共同代次', () => {
  const localGen = hash('a');
  const local = lineage(localGen, [hash('1'), hash('2'), hash('2'), hash('3'), hash('4'), hash('8')]);
  const out = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
    // 本机父链包含该对端代次：localAhead
    entry({ generation: hash('4'), localLineage: local, parents: [hash('1')], online: true, peerDeviceId: 'P1', peerName: 'P1' }),
    // 对端父链包含本机代次：remoteAhead
    entry({ generation: hash('5'), localLineage: local, parents: [hash('2'), localGen], online: true, peerDeviceId: 'P2', peerName: 'P2' }),
    // 双方父链无直接包含，但共享多个祖先（排序去重）
    entry({ generation: hash('6'), localLineage: local, parents: [hash('7'), hash('3'), hash('1'), hash('1')], online: true, peerDeviceId: 'P3', peerName: 'P3' }),
    // 并发独立分支：无共同祖先
    entry({ generation: hash('7'), localLineage: local, parents: [hash('9'), hash('b')], online: true, peerDeviceId: 'P4', peerName: 'P4' }),
    // 双方互相包含（环）：不推断方向
    entry({ generation: hash('8'), localLineage: local, parents: [hash('5'), localGen], online: true, peerDeviceId: 'P5', peerName: 'P5' }),
    // 离线来源：即使父链匹配也不判断
    entry({ generation: hash('4'), localLineage: local, parents: [hash('1')], online: false, peerDeviceId: 'P6', peerName: 'P6' }),
  ]));
  assert.equal(out.conflicts.length, 5);
  const source = (gen, peer) => out.conflicts
    .find((c) => c.generation === gen)
    .sources.find((s) => s.peerDeviceId === peer);

  assert.equal(source(hash('4'), 'P1').relation, 'localAhead');
  assert.deepEqual(source(hash('4'), 'P1').commonGenerations, [hash('4')]);

  assert.equal(source(hash('5'), 'P2').relation, 'remoteAhead');
  assert.deepEqual(source(hash('5'), 'P2').commonGenerations, [localGen]);

  assert.equal(source(hash('6'), 'P3').relation, 'sharedAncestors');
  assert.deepEqual(source(hash('6'), 'P3').commonGenerations, [hash('1'), hash('3')]);

  assert.equal(source(hash('7'), 'P4').relation, 'unknown');
  assert.deepEqual(source(hash('7'), 'P4').commonGenerations, []);

  assert.equal(source(hash('8'), 'P5').relation, 'unknown');
  assert.deepEqual(source(hash('8'), 'P5').commonGenerations, []);

  // 同代分组内各来源关系独立，组内在线/离线汇总不变
  const group4 = out.conflicts.find((c) => c.generation === hash('4'));
  assert.equal(group4.sources.length, 2);
  assert.equal(group4.online, true);
  assert.equal(group4.peerDeviceId, 'P1');
  assert.equal(source(hash('4'), 'P6').relation, 'unknown');
  assert.deepEqual(source(hash('4'), 'P6').commonGenerations, []);
});

test('syncGroupForceCandidatesJson: 非法代次链或父代次校验失败时 relation=unknown', () => {
  const localGen = hash('a');
  const bad = [
    // 本机代次不是合法哈希
    { localLineage: lineage('bad', [hash('1')]), parents: [hash('1')] },
    // 对端代次不是合法哈希
    { localLineage: lineage(localGen, [hash('1')]), parents: [hash('1'), 'bad'] },
    // 父代次含自身代次（本机）
    { localLineage: lineage(localGen, [localGen]), parents: [hash('1')] },
    // 父代次含自身代次（对端）
    { localLineage: lineage(localGen, [hash('1')]), parents: [hash('c'), hash('c')], generation: hash('c') },
    // 父代次超上限
    { localLineage: lineage(localGen, Array.from({ length: 257 }, () => null)), parents: [hash('1')] },
    // 父代次大写哈希
    { localLineage: lineage(localGen, [hash('a').toUpperCase()]), parents: [hash('1')] },
  ];
  for (const [i, item] of bad.entries()) {
    const out = callJson(native.syncGroupForceCandidatesJson, JSON.stringify([
      entry({
        generation: hash('c'),
        online: true,
        peerDeviceId: `X${i}`,
        peerName: `X${i}`,
        ...item,
      }),
    ]));
    const source = out.conflicts[0].sources[0];
    assert.equal(source.relation, 'unknown', `case ${i}`);
    assert.deepEqual(source.commonGenerations, [], `case ${i}`);
  }
});
