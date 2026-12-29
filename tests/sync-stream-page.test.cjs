const { test } = require('node:test');
const assert = require('node:assert/strict');
const { streamSync, pushEvents } = require('../dist/storage-test.cjs');

function setup(incoming, outgoing = { ops: [] }) {
  const writes = [];
  const ctx = {
    identity: { deviceId: 'local' }, status: { pulled: 0, pushed: 0 }, sync: { delivery: {} },
    state: { async call(action, args) {
      if (action === 'syncOpCursor' && args.seq === undefined) return 4;
      if (action === 'syncOpsStream') return outgoing;
      writes.push([action, args]);
      return action === 'syncApplyOps' ? { applied: args.ops.length, savedSeq: args.cursor.seq } : args.seq;
    } },
  };
  const post = async (path, args) => {
    if (path === '/sync/ops/stream') return incoming;
    writes.push([path, args]);
    return { ok: true };
  };
  const run = () => streamSync(ctx, post, 'test', new AbortController().signal, {
    peerDevice: 'remote', peerIndex: 'r', peerSeq: 7, peerCursor: 4,
    ownIndex: 'l', ownMaxSeq: 7, studyChanges: true,
  });
  return { run, ctx, writes };
}

test('事件页在两端写入前拒绝索引切换、空转、游标倒退及非法事件', async () => {
  for (const patch of [{ reset: true }, { indexId: 'changed' }, { nextSeq: 3 }, { nextSeq: '5' },
    { nextSeq: 4 }, { nextSeq: 4, ops: [], more: true }, { ops: [null] }, { ops: null }]) {
    const page = { ops: [{}], nextSeq: 5, ...patch };
    for (const fixture of [setup(page), setup({ ops: [] }, page)]) {
      await assert.rejects(fixture.run());
      assert.deepEqual(fixture.writes, []);
      assert.deepEqual(fixture.ctx.status, { pulled: 0, pushed: 0 });
    }
  }
});

test('过滤空页仍同步位置，落后回执不允许进入推送', async () => {
  const page = { ops: [], nextSeq: 7 };
  const ok = setup(page, page);
  await ok.run();
  assert.deepEqual(ok.writes, [['syncApplyOps', { ops: [], peer: 'test', cursor: { deviceId: 'remote', indexId: 'r', seq: 7 } }],
    ['/sync/push', { ops: [], deviceId: 'local', opIndex: 'l', opSeq: 7 }]]);
  const bad = setup(page, page);
  const call = bad.ctx.state.call;
  bad.ctx.state.call = (action, args) => args.cursor?.seq === 7 ? { applied: 0, savedSeq: 4 } : call(action, args);
  await assert.rejects(bad.run(), /游标/);
  assert.deepEqual(bad.writes, []);
});

test('拒绝无效推送回执，保留时钟错误和待确认数', async () => {
  const { ctx } = setup({ ops: [] });
  for (const reply of [{ ok: false, error: 'clock-skew', detail: '校准时间' }, { applied: '1' }, { ok: false, applied: 1 }]) {
    await assert.rejects(pushEvents(ctx, async () => reply, { ops: [{}] }), reply.detail ? /校准时间/ : /同步数据/);
    assert.equal(ctx.sync.delivery.awaiting, 1);
    assert.equal(ctx.status.pushed, 0);
  }
});
