const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const bundle = buildSync({
  entryPoints: [join(__dirname, '../src/app/force-history.ts')],
  platform: 'node',
  bundle: true,
  format: 'cjs',
  write: false,
});
const mod = {};
new Function('module', 'require', '__dirname', bundle.outputFiles[0].text)(mod, require, __dirname);
const { readForceHistory, recordForceHistory } = mod.exports;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'kn-force-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const entry = (at, device, direction, result, backup) => ({
  at,
  device,
  direction,
  result,
  ...(backup ? { backup } : {}),
});

test('按 sharedId 隔离、按时间倒序、去重并保留真实备份名', t => {
  const dir = fixture(t);
  const shared = 'abcDEF_-123';
  assert.deepEqual(readForceHistory(dir, shared), []);

  const first = entry(1700000000000, 'PC-A', 'PC-A → 各端', '已生成强制同步快照');
  const second = entry(1700000001000, 'PC-B', 'PC-B → 本机', '已覆盖本机', 'force-2026-12-28');
  recordForceHistory(dir, shared, first);
  recordForceHistory(dir, shared, second);
  recordForceHistory(dir, shared, second);

  assert.deepEqual(readForceHistory(dir, shared), [second, first]);
  assert.deepEqual(readForceHistory(dir, 'other'), []);
  assert.equal(readForceHistory(dir, shared)[0].backup, 'force-2026-12-28');
});

test('自动创建目录并保留最新 200 条', t => {
  const dir = fixture(t);
  for (let i = 0; i < 250; i++)
    recordForceHistory(dir, 'bulk', entry(1700000000000 + i, 'D', 'A → B', '完成'));

  const rows = readForceHistory(dir, 'bulk');
  assert.equal(rows.length, 200);
  assert.equal(rows[0].at, 1700000000249);
  assert.equal(rows[199].at, 1700000000050);
});

test('损坏文件或写盘失败静默降级，不影响主流程', t => {
  const dir = fixture(t);
  const shared = 'abcDEF_-123';
  const blocked = join(dir, 'blocked');
  writeFileSync(blocked, 'x');
  assert.doesNotThrow(() => recordForceHistory(blocked + '/child', shared, entry(1, 'D', 'A → B', '完成')));
  assert.deepEqual(readForceHistory(blocked + '/child', shared), []);

  const { mkdirSync, writeFileSync: write } = require('node:fs');
  mkdirSync(join(dir, 'force-history'), { recursive: true });
  write(join(dir, 'force-history', 'corrupt.json'), '{bad');
  assert.deepEqual(readForceHistory(dir, 'corrupt'), []);
  assert.doesNotThrow(() => recordForceHistory(dir, 'corrupt', entry(1, 'D', 'A → B', '完成')));
  assert.equal(readForceHistory(dir, 'corrupt').length, 1);
});

const withDecision = (at, device, direction, result, decisionId, backup) => ({
  ...entry(at, device, direction, result, backup),
  decisionId,
});

test('相同 decisionId 多次回执只保留一条并更新最新状态', t => {
  const dir = fixture(t);
  const shared = 'abcDEF_-123';
  recordForceHistory(dir, shared, withDecision(1700000000000, 'PC-A', 'PC-A → 各端', '已生成强制同步快照', 'dec-001'));
  recordForceHistory(
    dir,
    shared,
    withDecision(1700000005000, 'PC-A', 'PC-A → 各端', 'PC-B 已应用', 'dec-001', 'force-bak-1'),
  );
  recordForceHistory(dir, shared, withDecision(1700000009000, 'PC-C', 'PC-C → 本机', '已应用', 'dec-001', 'force-bak-2'));

  const rows = readForceHistory(dir, shared);
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    at: 1700000009000,
    device: 'PC-C',
    direction: 'PC-C → 本机',
    result: '已应用',
    backup: 'force-bak-2',
    decisionId: 'dec-001',
  });

  // 新回执不带备份时更新为无备份状态
  recordForceHistory(dir, shared, withDecision(1700000010000, 'PC-C', 'PC-C → 本机', '已完成', 'dec-001'));
  const updated = readForceHistory(dir, shared);
  assert.equal(updated.length, 1);
  assert.deepEqual(updated[0], {
    at: 1700000010000,
    device: 'PC-C',
    direction: 'PC-C → 本机',
    result: '已完成',
    decisionId: 'dec-001',
  });
});

test('不同 decisionId 独立保留，不按字段去重', t => {
  const dir = fixture(t);
  const shared = 'multi';
  recordForceHistory(dir, shared, withDecision(1700000000000, 'D', 'A → B', '完成', 'dec-a'));
  recordForceHistory(dir, shared, withDecision(1700000000000, 'D', 'A → B', '完成', 'dec-b'));

  const rows = readForceHistory(dir, shared);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => row.decisionId).sort(), ['dec-a', 'dec-b']);
});

test('旧无 decisionId 记录兼容并保留原去重逻辑', t => {
  const dir = fixture(t);
  const shared = 'legacy';
  const old = entry(1700000000000, 'D', 'A → B', '完成', 'force-old');
  recordForceHistory(dir, shared, old);
  recordForceHistory(dir, shared, old);
  recordForceHistory(dir, shared, withDecision(1700000002000, 'D', 'A → B', '完成', 'dec-x'));

  const rows = readForceHistory(dir, shared);
  assert.equal(rows.length, 2);
  const legacy = rows.find(row => row.at === 1700000000000);
  assert.deepEqual(legacy, old);
  assert.equal('decisionId' in legacy, false);
  assert.equal(rows.find(row => row.at === 1700000002000).decisionId, 'dec-x');
});

test('恶意或非法 decisionId 被忽略，条目仍按无 id 逻辑保存', t => {
  const dir = fixture(t);
  const shared = 'evil';
  const badIds = ['../evil', 'a'.repeat(121), 'has space', '中文', 'x/y', 'a.b', 'id\n', 42, null, {}];
  badIds.forEach((id, i) => {
    recordForceHistory(dir, shared, { ...entry(1700000000000 + i, 'D', 'A → B', '完成'), decisionId: id });
  });
  const rows = readForceHistory(dir, shared);
  assert.equal(rows.length, badIds.length);
  for (const row of rows) assert.equal('decisionId' in row, false);

  // 非法 id 不进入按裁决归并路径，重复回执仍按原字段去重
  recordForceHistory(dir, shared, { ...entry(1700000000000, 'D', 'A → B', '完成'), decisionId: '../evil' });
  assert.equal(readForceHistory(dir, shared).length, badIds.length);
});

test('迁入的基准只补发起事实，不虚构接收方向或重复已有的裁决', () => {
  const offer = {force:true, generation:'a'.repeat(64), initiatorName:'PC', createdAt:123};
  const include = (history, value=offer) => mod.exports.includeForceOrigin(history,value,'基准发起记录','已生成强制同步基准');
  const rows = include([]);
  assert.deepEqual(rows, [{at:123, device:'PC', direction:'基准发起记录', result:'已生成强制同步基准',decisionId:offer.generation}]);
  assert.equal(include(rows), rows);
  const accepted = [{...rows[0],at:456,result:'已覆盖本机'}];
  assert.equal(include(accepted),accepted);
  assert.deepEqual(include([], {...offer,force:false}),[]);
  assert.deepEqual(include([], {...offer,createdAt:undefined}),[]);
});
