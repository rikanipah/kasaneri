// 真会话、排程冲突扫描与后台列表。用可控的空闲定时器重排入站回执，避免墙钟等待。
const test = require('node:test'), assert = require('node:assert/strict');
const fs = require('node:fs'), path = require('node:path'), os = require('node:os');
const { transformSync } = require('esbuild');
const { getRustCore } = require('../dist/storage-test.cjs');
const callRustDomain = (op, args) => JSON.parse(getRustCore().domainCallJson(op, JSON.stringify(args)));

function load(file, imports, timer = setTimeout) {
  const source = fs.readFileSync(path.join(__dirname, '../src/sync', file + '.ts'), 'utf8');
  const js = transformSync(source, { loader: 'ts', format: 'cjs' }).code;
  const mod = { exports: {} };
  Function('module', 'exports', 'require', 'setTimeout', js)(mod, mod.exports, id => {
    if (id.startsWith('node:')) return require(id);
    if (id.endsWith('/i18n')) return { t: s => s };
    if (!(id in imports)) throw Error(id);
    return imports[id];
  }, timer);
  return mod.exports;
}

const counts = load('../core/sync-conflict-counts', { './rust-core': { callRustDomain } });
const state = load('runtime/state-store', {
  '../../core/sync-conflict-counts': counts, '../auth-transport': {}, './device-pairing': {}, './share-book': {},
  './gap-protocol': { GapProtocolStore: class {} },
});
const resolve = load('conflicts/resolve-conflict', {
  '../../core/rust-core': { callRustDomain }, '../op-reducers': {}, './conflict-store': {},
});
const files = load('conflicts/conflict-files', {
  '../../core/sync-conflict-counts': counts, './resolve-conflict': resolve, './conflict-store': {},
});
const session = load('runtime/session-data', {
  './restore-checks': load('runtime/restore-checks', { '../auth-transport': {}, './share-book': {} }),
  '../auth-transport': { normalizePeers: () => [], defaultSyncPort: () => 38641 }, '../conflicts': files, './state-store': state,
});

for (const extra of [0, 5]) test('后台入站争议增减、空闲回收和迟到保护，其他冲突 ' + extra + ' 项', { timeout: 10000 }, async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-count-'));
  const entry = { id: 'back', sharedId: 'share', path: stateDir };
  let target, idle, closed, disputed = false, blocked, round = 0;
  const pool = load('runtime/worker-pool', {
    '../../core/sync-conflict-counts': counts, './state-store': state, './session-data': session,
  }, fn => {
    idle = fn;
    return { unref() { return this; } };
  });
  const scanned = Promise.withResolvers();
  const { createBackgroundSync } = load('runtime/background', {
    './session-data': session,
    './worker-pool': pool,
    './library-sharing': { validGrant: () => true },
    './library-listener': { createLibraryListener(_deps, _verify, options) {
      target = options.target;
      return { attach() {}, detach() {}, port: () => 0, async refresh() {}, async stop() {} };
    } },
    './server-discovery': { serverOptions: s => s.deps },
    './round-scheduler': { async runSyncCycle(s) {
      await state.refreshPendingCounts(s);
      Object.assign(s.status, { contentConflicts: extra ? 2 : 0, okPeers: 1, lastCheck: Date.now(), lastOk: Date.now() });
      setImmediate(scanned.resolve);
    } },
  });
  const file = '2026-01-01T00-00-00-000Z_1234567890abcdefabcd.json';
  const pair = ['schedule:aaaaaaaa', 'schedule:bbbbbbbb'];
  const detail = { nodeId: 'card', local: { id: pair[0] }, incoming: { id: pair[1] } };
  const decision = (i, n = round) => ({ pair, operationId: pair[i], at: 100 + n, round: n });
  async function request(action, input) {
    switch (action) {
      case 'settingGet':
        return { syncSettings: { startEnabled: true }, syncSecret: { pass: 'dGVzdA==' } }[input.key];
      case 'syncPendingCounts':
        return { clearPending: 0, clearDisputes: 0, clearRatings: 0, dirty: 0, staged: 0, pending: 0 };
      case 'syncSettingsConflicts': return extra ? [{}, {}, {}] : [];
      case 'syncConflictRecords': return disputed ? [{ file, detail, archived: true, at: 100, peer: 'p' }] : [];
      case 'syncConflictResolutions': {
        const result = input.items.length ? { [file]: {
          resolution: { choice: 'local', at: 100, operationId: pair[0] },
          dispute: { local: decision(0), incoming: decision(1) },
        } } : {};
        if (blocked) {
          const gate = blocked;
          blocked = null;
          gate.started.resolve();
          await gate.resume.promise;
        }
        return result;
      }
      case 'syncApplyDecisions':
        disputed = input.decisions[0].round === round;
        if (disputed) return { applied: 0, errors: ['两端选择不同'] };
        round++;
        return { applied: 1, errors: [] };
      default: throw Error(action);
    }
  }
  const bg = createBackgroundSync({
    stateDir, getVersion: () => 'test', sharing: { registry: () => ({ libraries: [entry], activeId: 'front' }) },
    writeLog: () => {},
  }, {
    devices: { list: () => [{ deviceId: 'peer' }] },
    shares: { byLibrary: () => [{ deviceId: 'peer', status: 'accepted' }] },
  }, { open() {
    closed = Promise.withResolvers();
    return { ready: Promise.resolve(), available: true, request, close: closed.resolve };
  } });
  t.after(async () => { await bg.suspend(); fs.rmSync(stateDir, { recursive: true, force: true }); });
  const open = () => target({ sharedId: entry.sharedId }).open();
  const retire = async lease => { lease.release(); idle(); await closed.promise; };
  const apply = (lease, add) => lease.deps.call('syncApplyDecisions', {
    decisions: [add ? decision(1) : decision(0, round + 1)],
  });
  await bg.attach({ sharedId: 'front', deps: { libraryId: () => 'front' } });
  await bg.manage({ action: 'rescan', libraryId: entry.id });
  await scanned.promise;
  const lastOk = bg.rows()[0].lastOk;
  function check(count, stage) {
    const row = bg.rows()[0];
    assert.equal(row.conflicts, extra + count, stage);
    assert.equal(row.phase, 'complete');
    assert.equal(row.lastOk, lastOk);
  }
  check(0, '出站完成');
  let lease = await open();
  await apply(lease, true);
  check(1, '活跃租约新增争议');
  await retire(lease);
  check(1, '空闲回收后');
  lease = await open();
  await apply(lease, false);
  check(0, '纯入站解决争议');
  await retire(lease);
  check(0, '解决后回收');
  for (const add of [true, false]) {
    const old = await open();
    const gate = blocked = { started: Promise.withResolvers(), resume: Promise.withResolvers() };
    const late = apply(old, add);
    await gate.started.promise;
    await retire(old);
    const fresh = await open();
    await apply(fresh, !add);
    check(Number(!add), '新租约收到相反结果');
    gate.resume.resolve();
    await late;
    check(Number(!add), '迟到结果被忽略');
    await retire(fresh);
    check(Number(!add), '新租约回收后');
  }
});
