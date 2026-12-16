/** 验证收到对端裁决后，同步会话给轻量状态提供的排程冲突计数。 */
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { buildSync } = require('esbuild');

const runtime = { exports: {} };
const bundle = buildSync({
  entryPoints: [join(__dirname, '../src/sync/runtime/session-data.ts')],
  platform: 'node',
  format: 'cjs',
  bundle: true,
  packages: 'external',
  write: false,
});
new Function('module', 'require', bundle.outputFiles[0].text)(runtime, require);
const { createSessionState } = runtime.exports;
const file = '2026-12-16T00-00-00-000Z_0123456789abcdef0123.json';
const record = {
  file,
  at: 1,
  peer: 'B',
  detail: { nodeId: 'card', local: { id: 'local-op-1' }, incoming: { id: 'remote-op-1' } },
};
const resolution = { choice: 'local', at: 2, operationId: 'local-op-1' };
const duplicate = { applied: 0, errors: [] };

function session(t, initial) {
  const dir = mkdtempSync(join(tmpdir(), 'sync-decision-count-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = [];
  const db = { reply: duplicate, lookup: { resolution, dispute: null }, fail: null, running: true };
  const { state } = createSessionState(
    {
      stateDir: dir,
      dataDir: dir,
      getVersion: () => 'test',
      isDatabaseRunning: () => db.running,
      writeLog: () => {},
      async call(action) {
        calls.push(action);
        if (action === db.fail) throw Error('模拟读取失败');
        switch (action) {
          case 'syncApplyDecisions':
            return db.reply;
          case 'syncConflictRecords':
            return [record];
          case 'syncConflictResolutions':
            if (db.hold) await db.hold;
            return { [file]: db.lookup };
          case 'syncConflictObsolete':
            return false;
          default:
            throw Error('非预期调用 ' + action);
        }
      },
    },
    { deviceId: 'same-device' },
  );
  state.status.conflicts = initial;
  async function receive(reply = duplicate) {
    calls.length = 0;
    db.reply = reply;
    const pair = db.lookup.resolution ? ['local-op-1', 'remote-op-1'] : ['local-op-2', 'remote-op-2'];
    const decisions = [{ pair, operationId: pair[db.lookup.dispute ? 1 : 0], at: 2 }];
    assert.deepEqual(await state.deps.call('syncApplyDecisions', { decisions }), reply);
    return state.status.conflicts;
  }
  return { db, calls, receive, count: () => state.status.conflicts };
}

test('应用决定后只读更新计数，同轮相反决定即使没有应用也应显示争议', async t => {
  const { db, calls, receive } = session(t, 1);
  const reads = ['syncApplyDecisions', 'syncConflictRecords', 'syncConflictResolutions'];
  assert.equal(await receive({ applied: 1, errors: [] }), 0);
  assert.deepEqual(calls, reads);
  db.lookup = { resolution, dispute: { local: 'local-op-1', incoming: 'remote-op-1' } };
  assert.equal(await receive({ applied: 0, errors: ['两端选择不同'] }), 1);
  assert.deepEqual(calls, reads);
});

for (const fail of ['syncConflictRecords', 'syncConflictResolutions', 'syncConflictObsolete']) {
  test(fail + ' 读取失败保留原值，仅原会话在重复裁决时补读一次', async t => {
    const a = session(t, 2),
      b = session(t, 3);
    a.db.lookup = { resolution: null, dispute: null };
    a.db.fail = fail;
    assert.equal(await a.receive({ applied: 1, errors: [] }), 2);
    assert.equal(a.calls.at(-1), fail);
    assert.equal(await b.receive(), 3);
    assert.deepEqual(b.calls, ['syncApplyDecisions']);
    a.db.fail = null;
    assert.equal(await a.receive(), 1);
    assert.deepEqual(a.calls, [
      'syncApplyDecisions',
      'syncConflictRecords',
      'syncConflictResolutions',
      'syncConflictObsolete',
    ]);
    assert.equal(await a.receive(), 1);
    assert.deepEqual(a.calls, ['syncApplyDecisions']);
    assert.equal(b.count(), 3);
  });
}

test('读取裁决途中会话失效，迟到的计数不能写回', async t => {
  const a = session(t, 2);
  const gate = Promise.withResolvers();
  a.db.hold = gate.promise;
  const result = a.receive({ applied: 1, errors: [] });
  await new Promise(setImmediate);
  assert.equal(a.calls.at(-1), 'syncConflictResolutions');
  a.db.running = false;
  gate.resolve();
  assert.equal(await result, 2);
  assert.equal(a.count(), 2);
});

for (const action of ['syncApplyOps', 'syncReplayPending']) {
  test(action + ' 仅在有未决且写入生效时重算过期冲突', async t => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-grade-count-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const calls = [];
    let applied = 0;
    const { state } = createSessionState(
      {
        dataDir: dir,
        stateDir: dir,
        getVersion: () => 'test',
        isDatabaseRunning: () => true,
        writeLog: () => {},
        async call(key) {
          calls.push(key);
          if (key === action) return { applied, conflicts: [] };
          if (key === 'syncConflictRecords') return [record];
          if (key === 'syncConflictResolutions') return { [file]: { resolution: null, dispute: null } };
          if (key === 'syncConflictObsolete') return true;
          throw Error('非预期调用 ' + key);
        },
      },
      { deviceId: 'observer' },
    );
    const run = async n => {
      applied = n;
      calls.length = 0;
      await state.deps.call(
        action,
        action === 'syncApplyOps' ? { ops: [{ kind: 'fsrs', nodeId: 'card' }] } : undefined,
      );
      return state.status.conflicts;
    };
    state.status.conflicts = 1;
    assert.equal(await run(0), 1);
    assert.deepEqual(calls, [action]);
    assert.equal(await run(1), 0);
    assert.deepEqual(calls, [action, 'syncConflictRecords', 'syncConflictResolutions', 'syncConflictObsolete']);
    assert.equal(await run(1), 0);
    assert.deepEqual(calls, [action]);
  });
}

for (const full of [false, true]) {
  test('本地刷新失败后' + (full ? '完整查询已恢复，空交换不再重扫' : '仅空裁决交换也能补读一次'), async t => {
    const dir = mkdtempSync(join(tmpdir(), 'sync-empty-count-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const calls = [];
    let fail = true;
    const { state, conflicts: files } = createSessionState(
      {
        dataDir: dir,
        stateDir: dir,
        getVersion: () => 'test',
        isDatabaseRunning: () => true,
        writeLog: () => {},
        async call(action) {
          calls.push(action);
          if (action === 'syncDecisions') return [];
          if (action === 'syncConflictRecords') return [record];
          if (action === 'syncConflictResolutions') {
            if (fail) throw Error('模拟本地裁决后的读取失败');
            return { [file]: { resolution: null, dispute: null } };
          }
          if (action === 'syncConflictObsolete') return false;
          throw Error('非预期调用 ' + action);
        },
      },
      { deviceId: 'local' },
    );
    state.status.conflicts = 2;
    assert.equal(await files.refreshScheduleCount(), false);
    assert.equal(state.status.conflicts, 2);
    assert.equal(calls.at(-1), 'syncConflictResolutions');
    fail = false;
    if (full) {
      assert.equal((await files.listScheduleConflicts()).length, 1);
      assert.equal(state.status.conflicts, 1);
    }
    const exchange = async () => {
      calls.length = 0;
      assert.deepEqual(await state.deps.call('syncDecisions'), []);
      assert.equal(state.status.conflicts, 1);
    };
    await exchange();
    const reads = ['syncConflictRecords', 'syncConflictResolutions', 'syncConflictObsolete'];
    assert.deepEqual(calls, full ? ['syncDecisions'] : ['syncDecisions', ...reads]);
    await exchange();
    assert.deepEqual(calls, ['syncDecisions']);
  });
}
