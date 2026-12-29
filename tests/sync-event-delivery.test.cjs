/** 核对逐批回执、清除历史的分页与排程事件写入的原子性。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { pushEvents, exchangeHistory, recordStudyChange, Repository } = require('../dist/storage-test.cjs');

test('已收到的批次与回执丢失的批次分别计数，拒绝无效结果', async () => {
  const ctx = { sync: { delivery: {} }, status: { pushed: 0 } };
  await pushEvents(ctx, async () => ({ applied: 0 }), { ops: [1, 2] });
  for (const failure of [
    async () => {
      throw Error('lost');
    },
    async () => null,
    async () => ({ ok: false }),
  ]) {
    await assert.rejects(pushEvents(ctx, failure, { ops: [3] }));
    assert.deepEqual(ctx.sync.delivery, { awaiting: 1, received: 2 });
    assert.equal(ctx.status.pushed, 2);
  }
  await pushEvents(ctx, async () => ({ applied: 1 }), { ops: [3] });
  assert.deepEqual(ctx.sync.delivery, { awaiting: 0, received: 3 });
});

test('清除凭据按 UTF-8 字节和条数切批，双方快照完成前不写入', async () => {
  for (const size of [0, 63, 64, 65]) {
    const left = Array.from({ length: size }, (_, i) => [i, '中文'.repeat(105)]);
    const sent = [];
    let done = 0;
    const endpoint = (rows, result) => async input => {
      if (input.items) {
        assert.equal(done, 2);
        assert.ok(input.items.length <= 64);
        assert.ok(Buffer.byteLength(JSON.stringify(input.items)) <= 28000);
        result.push(input.items);
        return { applied: 0 };
      }
      const end = input.offset + 64;
      if (end >= rows.length) done++;
      return { items: rows.slice(input.offset, end), more: end < rows.length, applied: 0 };
    };
    const own = endpoint(left, []);
    const peer = endpoint([], sent);
    await exchangeHistory(
      (_, body) => own(body),
      (_, body) => peer(body.exchange),
      new AbortController().signal,
      'decisions',
    );
    assert.deepEqual(sent.flat(), left);
    if (!size) assert.deepEqual(sent, [[]]);
  }
});

test('登记游标失败回滚排程事件，重试只登记一次', t => {
  const dir = fs.mkdtempSync(join(tmpdir(), 'kn-event-store-'));
  const db = new Repository(join(dir, 'library'));
  t.after(() => {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const id = db.create({ kind: 'topic', parentId: db.ensureDefaultFolder(), title: 'Test' }).node.id;
  const count = () => db.query('SELECT count(*) n FROM study_operations').get().n;
  const write = () => recordStudyChange(db, id, Date.now(), {}, {}, undefined, { operation: 'test' });
  const initial = count();
  const mock = t.mock.method(db.sync, 'appendSyncOp', () => {
    throw Error('stream failure');
  });
  assert.throws(write, /stream failure/);
  assert.equal(count(), initial);
  mock.mock.restore();
  write();
  assert.equal(count(), initial + 1);
});

test('清除凭据恰好 28000 字节时合批，多一字节时拆批', async () => {
  for (const extra of [0, 1]) {
    const items = ['汉'.repeat(4665) + 'a', 'b'.repeat(13997 + extra)];
    assert.equal(Buffer.byteLength(JSON.stringify(items)), 28000 + extra);
    const sent = [];
    await exchangeHistory(
      async () => ({ items, more: false }),
      async (_, { exchange }) => {
        if (exchange.items) sent.push(exchange.items);
        return { items: [], more: false };
      },
      new AbortController().signal,
      'markers',
    );
    assert.equal(sent.length, 1 + extra);
    assert.deepEqual(sent.flat(), items);
  }
});

test('收据嵌套字段换序去重，差集双向发送，重复项只发一次', async () => {
  const own = [{ id: 'a', link: { proof: 'p', value: 1 } }, { id: 'b' }, { id: 'b' }];
  const remote = [{ link: { value: 1, proof: 'p' }, id: 'a' }, { id: 'c' }];
  const writes = [];
  const endpoint = (side, items) => async input => {
    if (input.items) writes.push([side, input.items]);
    return { items, more: false, applied: 0 };
  };
  await exchangeHistory((_, input) => endpoint('pc', own)(input),
    (_, { exchange }) => endpoint('kn', remote)(exchange), new AbortController().signal, 'markers');
  assert.deepEqual(writes, [['pc', [{ id: 'c' }]], ['kn', [{ id: 'b' }]]]);
});
